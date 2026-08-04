import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env, ImportRow, ImportWorkflowParams, TranscodeWorkflowParams, VimeoVideo } from "./types";
import { decryptSecret } from "./crypto";
import { hlsReferences, resolveHlsReference } from "./hls";
import {
  getTextTracks,
  getVimeoVideo,
  isPubliclyPlayable,
  listVimeoPage,
  numericVimeoId,
  projectedAdaptiveBytes,
  projectedSourceBytes,
  resolveVimeoSource,
  selectVimeoSource,
  validateVimeoCdnUrl,
} from "./vimeo";

type EncodeResult = {
  masterKey: string;
  posterKey: string;
  width: number;
  height: number;
  duration: number;
  fps: number;
  renditions: Array<{
    name: string;
    width: number;
    height: number;
    fps: number;
    targetBitrate: number;
    maxBitrate: number;
  }>;
};

type CaptionTrack = { language: string; label: string; key: string; default: boolean };

function now(): string {
  return new Date().toISOString();
}

async function importWithToken(env: Env, importId: string): Promise<{ row: ImportRow; token: string }> {
  const row = await env.DB.prepare("SELECT * FROM imports WHERE id = ?").bind(importId).first<ImportRow>();
  if (!row?.encrypted_token || !row.token_iv) throw new Error("Import credentials are unavailable or expired");
  if (Date.parse(row.expires_at) <= Date.now()) throw new Error("Import credentials expired");
  const token = await decryptSecret(row.encrypted_token, row.token_iv, env.VIMEO_TOKEN_ENCRYPTION_KEY);
  return { row, token };
}

export class VimeoImportWorkflow extends WorkflowEntrypoint<Env, ImportWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<ImportWorkflowParams>>, step: WorkflowStep): Promise<unknown> {
    const { importId, mode } = event.payload;
    if (mode === "scan") {
      try {
        await step.do("scan complete Vimeo library", { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } }, async () => {
          const { token } = await importWithToken(this.env, importId);
          let next: string | null | undefined;
          let total = 0;
          let totalBytes = 0;
          let totalDuration = 0;
          let projected = 0;
          do {
            const page = await listVimeoPage(token, next);
            const pageNext = page.paging?.next;
            for (let offset = 0; offset < page.data.length; offset += 4) {
              const group = page.data.slice(offset, offset + 4);
              for (const video of group) {
                const id = numericVimeoId(video);
                let source: Awaited<ReturnType<typeof resolveVimeoSource>> | null = null;
                let sourceError: string | null = null;
                try {
                  source = selectVimeoSource(video);
                } catch (error) {
                  sourceError = error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000);
                }
                const size = source?.file.size ?? (source?.kind === "public_hls" ? projectedSourceBytes(video) : null);
                const playable = isPubliclyPlayable(video);
                await this.env.DB.prepare(`
                  INSERT INTO import_items
                    (import_id, video_id, status, title, privacy, publicly_embeddable, modified_at, width, height,
                     duration_seconds, source_bytes, source_kind, metadata, error, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(import_id, video_id) DO UPDATE SET
                    status=excluded.status,title=excluded.title,privacy=excluded.privacy,publicly_embeddable=excluded.publicly_embeddable,
                    modified_at=excluded.modified_at,width=excluded.width,height=excluded.height,
                    duration_seconds=excluded.duration_seconds,source_bytes=excluded.source_bytes,
                    source_kind=excluded.source_kind,metadata=excluded.metadata,error=excluded.error,updated_at=excluded.updated_at
                `).bind(
                  importId, id, source ? "scanned" : "failed", video.name ?? "", video.privacy?.view ?? "private", playable ? 1 : 0,
                  video.modified_time ?? null, video.width ?? null, video.height ?? null, video.duration ?? null,
                  size, source?.kind ?? null, JSON.stringify(video), sourceError, now(),
                ).run();
                total += 1;
                totalBytes += size ?? 0;
                totalDuration += video.duration ?? 0;
                projected += projectedAdaptiveBytes(video);
              }
              await this.env.DB.prepare(`
                UPDATE imports SET total_items=?,total_bytes=?,total_duration_seconds=?,projected_stream_bytes=?,
                  scan_cursor=?,updated_at=? WHERE id=?
              `).bind(total, totalBytes, totalDuration, projected, pageNext ?? null, now(), importId).run();
            }
            next = pageNext;
          } while (next);
          const failed = await this.env.DB.prepare(
            "SELECT COUNT(*) count FROM import_items WHERE import_id=? AND status='failed'",
          ).bind(importId).first<{ count: number }>();
          await this.env.DB.prepare(
            "UPDATE imports SET status='awaiting_confirmation',failed_items=?,scan_cursor=NULL,updated_at=? WHERE id=?",
          ).bind(failed?.count ?? 0, now(), importId).run();
        });
        return { status: "awaiting_confirmation" };
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000);
        await this.env.DB.prepare(`
          UPDATE imports SET status='failed',error=?,encrypted_token=NULL,token_iv=NULL,updated_at=?,completed_at=? WHERE id=?
        `).bind(message, now(), now(), importId).run();
        throw error;
      }
    }

    await step.do("queue deterministic child workflows", async () => {
      await this.env.DB.prepare("UPDATE imports SET status='running', updated_at=? WHERE id=?").bind(now(), importId).run();
      const items = await this.env.DB.prepare(
        "SELECT video_id, modified_at FROM import_items WHERE import_id=? AND status='scanned' ORDER BY video_id",
      ).bind(importId).all<{ video_id: string; modified_at: string | null }>();
      for (let offset = 0; offset < items.results.length; offset += 100) {
        const batch = items.results.slice(offset, offset + 100);
        const creates: WorkflowInstanceCreateOptions<TranscodeWorkflowParams>[] = [];
        for (const item of batch) {
          const existing = await this.env.DB.prepare("SELECT source_modified_at,current_version_id FROM videos WHERE id=?")
            .bind(item.video_id).first<{ source_modified_at: string | null; current_version_id: string | null }>();
          if (existing?.current_version_id && existing.source_modified_at && item.modified_at && existing.source_modified_at >= item.modified_at) {
            await this.env.DB.prepare("UPDATE import_items SET status='skipped', updated_at=? WHERE import_id=? AND video_id=?")
              .bind(now(), importId, item.video_id).run();
            continue;
          }
          const versionId = crypto.randomUUID();
          const workflowId = `vimeo-${importId}-${item.video_id}-${item.modified_at ?? "unknown"}`.replace(/[^A-Za-z0-9_-]/g, "-");
          await this.env.DB.prepare(
            "UPDATE import_items SET status='queued', version_id=?, workflow_id=?, updated_at=? WHERE import_id=? AND video_id=?",
          ).bind(versionId, workflowId, now(), importId, item.video_id).run();
          creates.push({ id: workflowId, params: { importId, videoId: item.video_id, versionId } });
        }
        if (creates.length) await this.env.TRANSCODE.createBatch(creates);
      }
      await reconcileImport(this.env, importId);
    });
    return { status: "running" };
  }
}

export class TranscodeWorkflow extends WorkflowEntrypoint<Env, TranscodeWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<TranscodeWorkflowParams>>, step: WorkflowStep): Promise<unknown> {
    const { importId, videoId, versionId } = event.payload;
    try {
      const prepared = await step.do("refresh Vimeo source and prepare version", { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" } }, async () => {
        if (!importId) {
          const version = await this.env.DB.prepare("SELECT source_key FROM versions WHERE id=?").bind(versionId).first<{ source_key: string }>();
          if (!version) throw new Error("Version not found");
          return { sourceKey: version.source_key, sourceUrl: null, sourceKind: "upload", captions: [] as CaptionTrack[] };
        }
        const { token } = await importWithToken(this.env, importId);
        const video = await getVimeoVideo(videoId, token);
        const importItem = await this.env.DB.prepare(
          "SELECT metadata FROM import_items WHERE import_id=? AND video_id=?",
        ).bind(importId, videoId).first<{ metadata: string }>();
        let resolvedSourceUrl: string | null = null;
        if (importItem?.metadata) {
          const metadata = JSON.parse(importItem.metadata) as { resolved_source_url?: unknown };
          if (typeof metadata.resolved_source_url === "string") {
            resolvedSourceUrl = validateVimeoCdnUrl(metadata.resolved_source_url).toString();
          }
        }
        const source = resolvedSourceUrl
          ? {
              kind: "public_hls" as const,
              file: { type: "application/vnd.apple.mpegurl", quality: "adaptive", link: resolvedSourceUrl },
            }
          : await resolveVimeoSource(video, this.env.BROWSER, this.env.PUBLIC_ORIGIN);
        const sourceKey = `sources/${videoId}/${versionId}/original`;
        const playable = isPubliclyPlayable(video);
        const tracks = await getTextTracks(videoId, token).catch(() => []);
        const captions = await copyTextTracks(this.env, tracks, token, videoId, versionId);
        const timestamp = now();
        await this.env.DB.batch([
          this.env.DB.prepare(`
            INSERT INTO videos (id,provider,title,description,privacy,published,publicly_embeddable,source_modified_at,provider_metadata,created_at,updated_at)
            VALUES (?,'vimeo',?,?,?,?,?,?,?, ?,?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,privacy=excluded.privacy,
              publicly_embeddable=excluded.publicly_embeddable,source_modified_at=excluded.source_modified_at,
              provider_metadata=excluded.provider_metadata,updated_at=excluded.updated_at
          `).bind(videoId, video.name ?? "", video.description ?? "", video.privacy?.view ?? "private", playable ? 1 : 0,
            playable ? 1 : 0, video.modified_time ?? null, JSON.stringify(video), timestamp, timestamp),
          this.env.DB.prepare(`
            INSERT INTO versions (id,video_id,status,source_key,source_name,source_content_type,source_size,source_kind,
              width,height,duration_seconds,caption_tracks,created_at)
            VALUES (?,?,'transferring',?,?,?,?,?,?,?,?,?,?)
          `).bind(versionId, videoId, sourceKey, `${videoId}-original`,
            source.kind === "public_hls" || source.kind === "hls" ? "video/mp4" : source.file.type ?? null,
            source.file.size ?? (source.kind === "public_hls" ? projectedSourceBytes(video) : null),
            source.kind, video.width ?? null, video.height ?? null, video.duration ?? null, JSON.stringify(tracks), timestamp),
        ]);
        return { sourceKey, sourceUrl: source.file.link ?? null, sourceKind: source.kind, captions };
      });

      const result = await step.do("encode adaptive HLS", { retries: { limit: 100, delay: "30 seconds", backoff: "constant" }, timeout: "6 hours" }, async (): Promise<EncodeResult> => {
        const stub = this.env.FFMPEG.getByName(versionId);
        const response = await stub.fetch("https://container.internal/encode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            videoId,
            versionId,
            sourceKey: prepared.sourceKey,
            sourceUrl: prepared.sourceUrl,
            sourceKind: prepared.sourceKind,
            captions: prepared.captions,
          }),
        });
        const body = await response.text();
        if (!response.ok) throw new Error(`FFmpeg container failed (${response.status}): ${body.slice(0, 1000)}`);
        return JSON.parse(body) as EncodeResult;
      });

      await step.do("verify assets and atomically publish", async () => {
        const measured = await verifyOutputGraph(this.env, videoId, versionId, result, prepared.captions);
        const timestamp = now();
        await this.env.DB.batch([
          this.env.DB.prepare(`
            UPDATE versions SET status='ready',master_key=?,poster_key=?,width=?,height=?,duration_seconds=?,frame_rate=?,
            renditions=?,source_size=?,storage_bytes=?,error=NULL,completed_at=?,published_at=? WHERE id=?
          `).bind(result.masterKey, result.posterKey, result.width, result.height, result.duration, result.fps,
            JSON.stringify(result.renditions), measured.sourceBytes, measured.storageBytes, timestamp, timestamp, versionId),
          this.env.DB.prepare("UPDATE videos SET current_version_id=?, updated_at=? WHERE id=?")
            .bind(versionId, timestamp, videoId),
          ...(importId ? [this.env.DB.prepare(
            "UPDATE import_items SET status='ready',updated_at=? WHERE import_id=? AND video_id=?",
          ).bind(timestamp, importId, videoId)] : []),
        ]);
      });
      return { status: "ready", videoId, versionId };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000);
      await this.env.DB.prepare("UPDATE versions SET status='failed',error=? WHERE id=?").bind(message, versionId).run().catch(() => undefined);
      if (importId) {
        await this.env.DB.prepare("UPDATE import_items SET status='failed',error=?,updated_at=? WHERE import_id=? AND video_id=?")
          .bind(message, now(), importId, videoId).run();
      }
      throw error;
    } finally {
      // This is independent of FfmpegContainer.fetch()'s own finally block.
      // Workflow steps are durable, so this still runs when an encode request
      // times out or the Container Durable Object is interrupted. The request
      // reaches only the DO and never starts a stopped container.
      await step.do("ensure FFmpeg container is destroyed", {
        retries: { limit: 10, delay: "5 seconds", backoff: "constant" },
        timeout: "1 minute",
      }, async () => {
        const response = await this.env.FFMPEG.getByName(versionId).fetch("https://container.internal/destroy", {
          method: "POST",
        });
        if (!response.ok) {
          throw new Error(`FFmpeg container destroy failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
        }
      }).catch((error) => {
        console.error("ffmpeg_container_workflow_cleanup_failed", {
          versionId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
      if (importId) await reconcileImport(this.env, importId);
    }
  }
}

async function verifyOutputGraph(
  env: Env,
  videoId: string,
  versionId: string,
  result: EncodeResult,
  captions: CaptionTrack[],
): Promise<{ sourceBytes: number; storageBytes: number }> {
  const prefix = `streams/${videoId}/${versionId}/`;
  if (result.masterKey !== `${prefix}master.m3u8` || result.posterKey !== `${prefix}poster.jpg`) {
    throw new Error("Container returned output keys outside its assigned version");
  }
  const measured = new Map<string, number>();
  for (const key of [result.posterKey, ...captions.map((track) => track.key)]) {
    const object = key.startsWith(prefix) ? await env.MEDIA.head(key) : null;
    if (!object) throw new Error(`Container did not produce ${key}`);
    measured.set(key, object.size);
  }

  const pending = [result.masterKey];
  const seen = new Set<string>();
  let mediaObjects = 0;
  while (pending.length) {
    const key = pending.shift()!;
    if (seen.has(key)) continue;
    if (seen.size >= 10_000) throw new Error("HLS output graph is unexpectedly large");
    seen.add(key);
    const object = await env.MEDIA.get(key);
    if (!object) throw new Error(`Container did not produce ${key}`);
    measured.set(key, object.size);
    if (object.size > 5 * 1024 * 1024) throw new Error(`HLS playlist is unexpectedly large: ${key}`);
    const manifest = await object.text();
    for (const reference of hlsReferences(manifest)) {
      const childKey = resolveHlsReference(key, reference, prefix);
      if (childKey.endsWith(".m3u8")) {
        pending.push(childKey);
      } else {
        const child = await env.MEDIA.head(childKey);
        if (!child) throw new Error(`Container did not produce ${childKey}`);
        measured.set(childKey, child.size);
        mediaObjects += 1;
      }
    }
  }
  if (seen.size < 2 || mediaObjects < result.renditions.length * 2) {
    throw new Error("HLS output graph is incomplete");
  }
  const source = await env.MEDIA.head(`sources/${videoId}/${versionId}/original`);
  if (!source) throw new Error("Retained original source is missing");
  return {
    sourceBytes: source.size,
    storageBytes: source.size + [...measured.values()].reduce((total, size) => total + size, 0),
  };
}

async function reconcileImport(env: Env, importId: string): Promise<void> {
  const counts = await env.DB.prepare(`
    SELECT
      SUM(CASE WHEN status='ready' THEN 1 ELSE 0 END) completed,
      SUM(CASE WHEN status='skipped' THEN 1 ELSE 0 END) skipped,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
      SUM(CASE WHEN status IN ('scanned','queued','transferring','processing') THEN 1 ELSE 0 END) pending
    FROM import_items WHERE import_id=?
  `).bind(importId).first<{ completed: number; skipped: number; failed: number; pending: number }>();
  const terminal = (counts?.pending ?? 0) === 0;
  await env.DB.prepare(`
    UPDATE imports SET completed_items=?,skipped_items=?,failed_items=?,status=?,
      encrypted_token=CASE WHEN ? THEN NULL ELSE encrypted_token END,
      token_iv=CASE WHEN ? THEN NULL ELSE token_iv END,
      completed_at=CASE WHEN ? THEN ? ELSE completed_at END,updated_at=? WHERE id=?
  `).bind(counts?.completed ?? 0, counts?.skipped ?? 0, counts?.failed ?? 0, terminal ? "complete" : "running",
    terminal ? 1 : 0, terminal ? 1 : 0, terminal ? 1 : 0, now(), now(), importId).run();
}

async function copyTextTracks(
  env: Env,
  tracks: Array<Record<string, unknown>>,
  token: string,
  videoId: string,
  versionId: string,
): Promise<CaptionTrack[]> {
  const copied: CaptionTrack[] = [];
  const used = new Set<string>();
  for (const track of tracks) {
    const rawLanguage = String(track.language ?? track.lang ?? "und").toLowerCase();
    let language = rawLanguage.replace(/[^a-z0-9-]/g, "-").slice(0, 32) || "und";
    let suffix = 2;
    while (used.has(language)) language = `${rawLanguage}-${suffix++}`.replace(/[^a-z0-9-]/g, "-").slice(0, 32);
    used.add(language);
    const rawUrl = typeof track.link === "string" ? track.link : typeof track.uri === "string" ? `https://api.vimeo.com${track.uri}` : null;
    if (!rawUrl) continue;
    const response = await fetch(rawUrl, {
      headers: { authorization: `Bearer ${token}`, accept: "text/vtt,text/plain;q=0.9,*/*;q=0.1" },
      redirect: "follow",
    });
    if (!response.ok) continue;
    let text = await response.text();
    if (!text.trimStart().startsWith("WEBVTT")) {
      text = `WEBVTT\n\n${text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")}`;
    }
    const key = `streams/${videoId}/${versionId}/captions/${language}.vtt`;
    await env.MEDIA.put(key, text, { httpMetadata: { contentType: "text/vtt; charset=utf-8" } });
    copied.push({
      language,
      label: String(track.name ?? track.label ?? language).slice(0, 128),
      key,
      default: Boolean(track.active) || copied.length === 0,
    });
  }
  return copied;
}
