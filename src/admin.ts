import { Hono } from "hono";
import { z } from "zod";
import type { Env, ImportRow, TranscodeWorkflowParams, VideoRow, VersionRow } from "./types";
import { encryptSecret } from "./crypto";
import { assertSafeId, HttpError, parseJson } from "./http";
import { validateVimeoCdnUrl, verifyVimeoCredentials } from "./vimeo";

type Variables = { accessIdentity: Record<string, unknown> };
export const admin = new Hono<{ Bindings: Env; Variables: Variables }>();

const timestamp = () => new Date().toISOString();
const TWO_GIB = 2 * 1024 * 1024 * 1024;
const FIFTEEN_MINUTES = 15 * 60;
const PART_SIZE = 16 * 1024 * 1024;

admin.get("/videos", async (c) => {
  const q = c.req.query("q")?.trim() ?? "";
  const status = c.req.query("status")?.trim() ?? "";
  const result = await c.env.DB.prepare(`
    SELECT v.*, ver.status version_status, ver.renditions, ver.source_size, ver.storage_bytes, ver.error
    FROM videos v LEFT JOIN versions ver ON ver.id=v.current_version_id
    WHERE (?='' OR v.id LIKE ? OR v.title LIKE ?)
      AND (?='' OR ver.status=? OR (?='published' AND v.published=1) OR (?='unpublished' AND v.published=0))
    ORDER BY v.updated_at DESC LIMIT 250
  `).bind(q, `%${q}%`, `%${q}%`, status, status, status, status).all();
  return c.json({ videos: result.results });
});

admin.get("/videos/:id", async (c) => {
  const id = assertSafeId(c.req.param("id"), "video ID");
  const video = await c.env.DB.prepare("SELECT * FROM videos WHERE id=?").bind(id).first<VideoRow>();
  if (!video) throw new HttpError(404, "Video not found");
  const versions = await c.env.DB.prepare("SELECT * FROM versions WHERE video_id=? AND status!='deleted' ORDER BY created_at DESC")
    .bind(id).all<VersionRow>();
  return c.json({ video, versions: versions.results, iframeUrl: `${new URL(c.req.url).origin}/video/${id}` });
});

admin.post("/videos/:id/publish", async (c) => setPublished(c.env, c.req.param("id"), true).then(() => c.json({ ok: true })));
admin.post("/videos/:id/unpublish", async (c) => setPublished(c.env, c.req.param("id"), false).then(() => c.json({ ok: true })));

admin.post("/videos/:id/rollback", async (c) => {
  const videoId = assertSafeId(c.req.param("id"), "video ID");
  const { versionId } = z.object({ versionId: z.string().min(1).max(128) }).parse(await parseJson(c.req.raw));
  assertSafeId(versionId, "version ID");
  const result = await c.env.DB.prepare(
    "UPDATE videos SET current_version_id=?,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM versions WHERE id=? AND video_id=? AND status='ready')",
  ).bind(versionId, timestamp(), videoId, versionId, videoId).run();
  if (!result.meta.changes) throw new HttpError(404, "Ready version not found");
  return c.json({ ok: true });
});

admin.post("/videos/:id/retry", async (c) => {
  const videoId = assertSafeId(c.req.param("id"), "video ID");
  const body = z.object({ versionId: z.string().optional() }).parse(await parseJson(c.req.raw).catch(() => ({})));
  const prior = body.versionId
    ? await c.env.DB.prepare("SELECT * FROM versions WHERE id=? AND video_id=?").bind(body.versionId, videoId).first<VersionRow>()
    : await c.env.DB.prepare("SELECT * FROM versions WHERE video_id=? ORDER BY created_at DESC LIMIT 1").bind(videoId).first<VersionRow>();
  if (!prior) throw new HttpError(404, "Version not found");
  const versionId = crypto.randomUUID();
  const sourceKey = `sources/${videoId}/${versionId}/original`;
  const source = await c.env.MEDIA.get(prior.source_key);
  if (!source) throw new HttpError(409, "Original source is unavailable");
  await c.env.MEDIA.put(sourceKey, source.body, source.httpMetadata ? { httpMetadata: source.httpMetadata } : undefined);
  await c.env.DB.prepare(`
    INSERT INTO versions (id,video_id,status,source_key,source_name,source_content_type,source_size,source_kind,created_at)
    VALUES (?,?,'queued',?,?,?,?,?,?)
  `).bind(versionId, videoId, sourceKey, prior.source_name, prior.source_content_type, prior.source_size, "retry", timestamp()).run();
  await c.env.TRANSCODE.create({ id: `retry-${versionId}`, params: { videoId, versionId } });
  return c.json({ versionId }, 202);
});

admin.delete("/videos/:id", async (c) => {
  const videoId = assertSafeId(c.req.param("id"), "video ID");
  const exists = await c.env.DB.prepare("SELECT id FROM videos WHERE id=?").bind(videoId).first();
  if (!exists) throw new HttpError(404, "Video not found");
  for (const prefix of [`sources/${videoId}/`, `streams/${videoId}/`]) {
    let cursor: string | undefined;
    do {
      const page = await c.env.MEDIA.list({ prefix, ...(cursor ? { cursor } : {}) });
      if (page.objects.length) await c.env.MEDIA.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  await c.env.DB.prepare("DELETE FROM videos WHERE id=?").bind(videoId).run();
  return c.json({ ok: true });
});

admin.post("/uploads", async (c) => {
  const body = z.object({
    videoId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    filename: z.string().min(1).max(512),
    contentType: z.string().min(1).max(128),
    size: z.number().int().positive().max(TWO_GIB),
    durationSeconds: z.number().positive().max(FIFTEEN_MINUTES),
    title: z.string().max(500).default(""),
    replace: z.boolean().default(false),
  }).parse(await parseJson(c.req.raw));
  const existing = await c.env.DB.prepare("SELECT id FROM videos WHERE id=?").bind(body.videoId).first();
  if (existing && !body.replace) throw new HttpError(409, "Video ID already exists; choose replace");
  const versionId = crypto.randomUUID();
  const uploadRecordId = crypto.randomUUID();
  const sourceKey = `sources/${body.videoId}/${versionId}/original`;
  const multipart = await c.env.MEDIA.createMultipartUpload(sourceKey, { httpMetadata: { contentType: body.contentType } });
  const now = timestamp();
  await c.env.DB.batch([
    c.env.DB.prepare(`
      INSERT INTO videos (id,provider,title,privacy,published,publicly_embeddable,created_at,updated_at)
      VALUES (?,'manual',?,'private',0,0,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,updated_at=excluded.updated_at
    `).bind(body.videoId, body.title || body.filename, now, now),
    c.env.DB.prepare(`
      INSERT INTO versions (id,video_id,status,source_key,source_name,source_content_type,source_size,source_kind,duration_seconds,created_at)
      VALUES (?,?,'uploading',?,?,?,?, 'upload',?,?)
    `).bind(versionId, body.videoId, sourceKey, body.filename, body.contentType, body.size, body.durationSeconds, now),
    c.env.DB.prepare(`
      INSERT INTO uploads (id,video_id,version_id,upload_id,source_key,filename,content_type,expected_size,duration_seconds,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).bind(uploadRecordId, body.videoId, versionId, multipart.uploadId, sourceKey, body.filename, body.contentType,
      body.size, body.durationSeconds, now, now),
  ]);
  return c.json({ uploadId: uploadRecordId, versionId, partSize: PART_SIZE }, 201);
});

admin.put("/uploads/:id/parts/:part", async (c) => {
  const id = assertSafeId(c.req.param("id"), "upload ID");
  const partNumber = Number(c.req.param("part"));
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) throw new HttpError(400, "Invalid part number");
  const row = await c.env.DB.prepare("SELECT * FROM uploads WHERE id=? AND status='uploading'").bind(id).first<{
    upload_id: string; source_key: string; expected_size: number; parts: string;
  }>();
  if (!row) throw new HttpError(404, "Upload not found");
  const length = Number(c.req.header("content-length"));
  if (!Number.isFinite(length) || length <= 0 || length > PART_SIZE) throw new HttpError(413, "Each upload chunk must be at most 16 MiB");
  const part = await c.env.MEDIA.resumeMultipartUpload(row.source_key, row.upload_id).uploadPart(partNumber, c.req.raw.body!);
  const parts = (JSON.parse(row.parts) as R2UploadedPart[]).filter((item) => item.partNumber !== partNumber);
  parts.push(part);
  parts.sort((a, b) => a.partNumber - b.partNumber);
  await c.env.DB.prepare("UPDATE uploads SET parts=?,updated_at=? WHERE id=?").bind(JSON.stringify(parts), timestamp(), id).run();
  return c.json(part);
});

admin.post("/uploads/:id/complete", async (c) => {
  const id = assertSafeId(c.req.param("id"), "upload ID");
  const row = await c.env.DB.prepare("SELECT * FROM uploads WHERE id=? AND status='uploading'").bind(id).first<{
    upload_id: string; source_key: string; expected_size: number; parts: string; version_id: string; video_id: string;
  }>();
  if (!row) throw new HttpError(404, "Upload not found");
  const parts = JSON.parse(row.parts) as R2UploadedPart[];
  if (!parts.length) throw new HttpError(400, "No upload parts");
  const object = await c.env.MEDIA.resumeMultipartUpload(row.source_key, row.upload_id).complete(parts);
  if (object.size !== row.expected_size) {
    await c.env.MEDIA.delete(row.source_key);
    throw new HttpError(400, `Upload size mismatch: expected ${row.expected_size}, received ${object.size}`);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE uploads SET status='complete',updated_at=? WHERE id=?").bind(timestamp(), id),
    c.env.DB.prepare("UPDATE versions SET status='queued' WHERE id=?").bind(row.version_id),
  ]);
  await c.env.TRANSCODE.create({ id: `upload-${row.version_id}`, params: { videoId: row.video_id, versionId: row.version_id } });
  return c.json({ ok: true, versionId: row.version_id }, 202);
});

admin.post("/imports/vimeo", async (c) => {
  const body = z.object({ appId: z.string().min(1).max(256), accessToken: z.string().min(20).max(4096) })
    .parse(await parseJson(c.req.raw));
  await verifyVimeoCredentials(body.appId, body.accessToken);
  const encrypted = await encryptSecret(body.accessToken, c.env.VIMEO_TOKEN_ENCRYPTION_KEY);
  const importId = crypto.randomUUID();
  const now = timestamp();
  const expires = new Date(Date.now() + 7 * 86400_000).toISOString();
  await c.env.DB.prepare(`
    INSERT INTO imports (id,app_id,encrypted_token,token_iv,status,expires_at,created_at,updated_at)
    VALUES (?,?,?,?,'scanning',?,?,?)
  `).bind(importId, body.appId, encrypted.ciphertext, encrypted.iv, expires, now, now).run();
  await c.env.VIMEO_IMPORT.create({ id: `scan-${importId}`, params: { importId, mode: "scan" } });
  return c.json({ importId, status: "scanning" }, 202);
});

admin.get("/imports", async (c) => {
  const imports = await c.env.DB.prepare(`
    SELECT id,provider,app_id,status,total_items,total_bytes,total_duration_seconds,projected_stream_bytes,
      completed_items,skipped_items,failed_items,error,expires_at,created_at,updated_at,completed_at
    FROM imports ORDER BY created_at DESC LIMIT 100
  `).all();
  return c.json({ imports: imports.results });
});

admin.get("/imports/:id", async (c) => {
  const id = assertSafeId(c.req.param("id"), "import ID");
  const row = await c.env.DB.prepare(`
    SELECT id,provider,app_id,status,total_items,total_bytes,total_duration_seconds,projected_stream_bytes,
      completed_items,skipped_items,failed_items,error,expires_at,created_at,updated_at,completed_at
    FROM imports WHERE id=?
  `).bind(id).first<ImportRow>();
  if (!row) throw new HttpError(404, "Import not found");
  const items = await c.env.DB.prepare(
    "SELECT video_id,status,title,privacy,publicly_embeddable,modified_at,width,height,duration_seconds,source_bytes,source_kind,version_id,error FROM import_items WHERE import_id=? ORDER BY video_id",
  ).bind(id).all();
  return c.json({ import: row, items: items.results });
});

admin.post("/imports/:id/sources", async (c) => {
  const id = assertSafeId(c.req.param("id"), "import ID");
  const body = z.object({
    sources: z.array(z.object({
      videoId: z.string().regex(/^\d+$/),
      url: z.string().url().max(8192),
    })).min(1).max(100),
  }).parse(await parseJson(c.req.raw));
  const row = await c.env.DB.prepare("SELECT status FROM imports WHERE id=?").bind(id).first<{ status: string }>();
  if (!row) throw new HttpError(404, "Import not found");
  if (row.status !== "awaiting_confirmation") throw new HttpError(409, "Import scan is not ready for source attachment");
  const seen = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  for (const source of body.sources) {
    if (seen.has(source.videoId)) throw new HttpError(400, `Duplicate Vimeo video ID: ${source.videoId}`);
    seen.add(source.videoId);
    const url = validateVimeoCdnUrl(source.url).toString();
    statements.push(c.env.DB.prepare(`
      UPDATE import_items SET status='scanned',source_kind='public_hls',
        source_bytes=COALESCE(source_bytes, CAST(
          duration_seconds * CASE
            WHEN MIN(width,height) < 360 THEN 0.9
            WHEN MIN(width,height) < 540 THEN 1.8
            WHEN MIN(width,height) < 720 THEN 3.2
            WHEN MIN(width,height) < 1080 THEN 5.5
            ELSE 8 END * 1000000 / 8 * 1.05 + 0.999
        AS INTEGER)),
        metadata=json_set(metadata,'$.resolved_source_url',?),error=NULL,updated_at=?
      WHERE import_id=? AND video_id=?
    `).bind(url, timestamp(), id, source.videoId));
  }
  const results = await c.env.DB.batch(statements);
  const updated = results.reduce((total, result) => total + Number(result.meta.changes ?? 0), 0);
  if (updated !== body.sources.length) throw new HttpError(400, "One or more Vimeo IDs do not belong to this import");
  await c.env.DB.prepare(`
    UPDATE imports SET
      total_bytes=(SELECT COALESCE(SUM(source_bytes),0) FROM import_items WHERE import_id=?),
      failed_items=(SELECT COUNT(*) FROM import_items WHERE import_id=? AND status='failed'),
      updated_at=? WHERE id=?
  `).bind(id, id, timestamp(), id).run();
  return c.json({ updated });
});

admin.post("/imports/:id/start", async (c) => {
  const id = assertSafeId(c.req.param("id"), "import ID");
  const row = await c.env.DB.prepare("SELECT status FROM imports WHERE id=?").bind(id).first<{ status: string }>();
  if (!row) throw new HttpError(404, "Import not found");
  if (row.status !== "awaiting_confirmation") throw new HttpError(409, "Import scan is not ready for confirmation");
  await c.env.DB.prepare("UPDATE imports SET status='queued',updated_at=? WHERE id=?").bind(timestamp(), id).run();
  await c.env.VIMEO_IMPORT.create({ id: `run-${id}`, params: { importId: id, mode: "run" } });
  return c.json({ status: "queued" }, 202);
});

admin.post("/imports/:id/queue-missing", async (c) => {
  const id = assertSafeId(c.req.param("id"), "import ID");
  const row = await c.env.DB.prepare(
    "SELECT encrypted_token,token_iv FROM imports WHERE id=?",
  ).bind(id).first<{ encrypted_token: string | null; token_iv: string | null }>();
  if (!row) throw new HttpError(404, "Import not found");
  if (!row.encrypted_token || !row.token_iv) throw new HttpError(409, "Import credentials are unavailable or expired");
  await c.env.DB.prepare(`
    UPDATE import_items SET status='skipped',error=NULL,updated_at=?
    WHERE import_id=? AND status='scanned' AND video_id IN (
      SELECT id FROM videos WHERE current_version_id IS NOT NULL
    )
  `).bind(timestamp(), id).run();
  const items = await c.env.DB.prepare(`
    SELECT ii.video_id FROM import_items ii
    LEFT JOIN videos v ON v.id=ii.video_id
    WHERE ii.import_id=? AND v.current_version_id IS NULL
      AND ii.status IN ('scanned','skipped','failed','queued')
    ORDER BY CAST(ii.video_id AS INTEGER)
  `).bind(id).all<{ video_id: string }>();
  if (!items.results.length) return c.json({ queued: 0 });
  const creates: WorkflowInstanceCreateOptions<TranscodeWorkflowParams>[] = [];
  const updates: D1PreparedStatement[] = [];
  for (const item of items.results) {
    const versionId = crypto.randomUUID();
    const workflowId = `repair-${id}-${item.video_id}-${crypto.randomUUID()}`;
    updates.push(c.env.DB.prepare(`
      UPDATE import_items SET status='queued',version_id=?,workflow_id=?,error=NULL,updated_at=?
      WHERE import_id=? AND video_id=?
    `).bind(versionId, workflowId, timestamp(), id, item.video_id));
    creates.push({ id: workflowId, params: { importId: id, videoId: item.video_id, versionId } });
  }
  await c.env.DB.batch([
    ...updates,
    c.env.DB.prepare("UPDATE imports SET status='running',completed_at=NULL,updated_at=? WHERE id=?")
      .bind(timestamp(), id),
  ]);
  await c.env.TRANSCODE.createBatch(creates);
  return c.json({ queued: creates.length }, 202);
});

async function setPublished(env: Env, rawId: string, published: boolean): Promise<void> {
  const id = assertSafeId(rawId, "video ID");
  if (published) {
    const video = await env.DB.prepare("SELECT current_version_id FROM videos WHERE id=?").bind(id).first<{ current_version_id: string | null }>();
    if (!video?.current_version_id) throw new HttpError(409, "Video has no ready version");
  }
  const result = await env.DB.prepare("UPDATE videos SET published=?,updated_at=? WHERE id=?")
    .bind(published ? 1 : 0, timestamp(), id).run();
  if (!result.meta.changes) throw new HttpError(404, "Video not found");
}
