import type { VimeoFile, VimeoVideo } from "./types";
import { HttpError } from "./http";
import puppeteer, { type Browser, type Page } from "@cloudflare/puppeteer";

const API = "https://api.vimeo.com";
const API_VERSION = "3.4";

function headers(token: string): Headers {
  return new Headers({
    authorization: `Bearer ${token}`,
    accept: `application/vnd.vimeo.*+json;version=${API_VERSION}`,
  });
}

export async function vimeoGet<T>(pathOrUrl: string, token: string): Promise<T> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${API}${pathOrUrl}`;
  const response = await fetch(url, { headers: headers(token), redirect: "follow" });
  if (!response.ok) {
    const details = (await response.text()).slice(0, 500);
    throw new HttpError(response.status, `Vimeo API ${response.status}: ${details || response.statusText}`);
  }
  return response.json<T>();
}

interface VimeoVerify {
  user?: { uri?: string; name?: string };
  app?: { uri?: string; client_id?: string; name?: string };
  scope?: string;
  scopes?: string[];
}

export async function verifyVimeoCredentials(
  appId: string,
  token: string,
): Promise<{ userUri: string; scopes: string[] }> {
  const verify = await vimeoGet<VimeoVerify>("/oauth/verify", token);
  const actualAppId = verify.app?.client_id ?? verify.app?.uri?.split("/").filter(Boolean).pop();
  if (!actualAppId || actualAppId !== appId) throw new HttpError(400, "The access token belongs to a different Vimeo app");
  const scopes = Array.isArray(verify.scopes)
    ? verify.scopes
    : (verify.scope ?? "").split(/[,\s]+/).filter(Boolean);
  const missing = ["public", "private", "video_files"].filter((scope) => !scopes.includes(scope));
  if (missing.length) throw new HttpError(400, `Vimeo token is missing required scopes: ${missing.join(", ")}`);
  if (!verify.user?.uri) throw new HttpError(400, "The Vimeo token is not authenticated as a user");
  return { userUri: verify.user.uri, scopes };
}

export interface VimeoPage {
  data: VimeoVideo[];
  paging?: { next?: string | null };
  total?: number;
}

const VIDEO_FIELDS = [
  "uri", "name", "description", "width", "height", "duration", "created_time", "modified_time",
  "privacy", "embed", "download", "files", "pictures", "metadata.connections.texttracks",
].join(",");

export async function listVimeoPage(token: string, next?: string | null): Promise<VimeoPage> {
  const url = next
    ? next
    : `/me/videos?per_page=100&sort=date&direction=desc&fields=${encodeURIComponent(VIDEO_FIELDS)}`;
  return vimeoGet<VimeoPage>(url, token);
}

export async function getVimeoVideo(videoId: string, token: string): Promise<VimeoVideo> {
  return vimeoGet<VimeoVideo>(`/videos/${videoId}?fields=${encodeURIComponent(VIDEO_FIELDS)}`, token);
}

export function numericVimeoId(video: VimeoVideo): string {
  const id = video.uri.split("/").filter(Boolean).pop() ?? "";
  if (!/^\d+$/.test(id)) throw new HttpError(502, `Vimeo returned an invalid video URI: ${video.uri}`);
  return id;
}

export function isPubliclyPlayable(video: VimeoVideo): boolean {
  return video.privacy?.view === "anybody" && video.privacy?.embed === "public";
}

function qualityScore(file: VimeoFile): number {
  const area = (file.width ?? 0) * (file.height ?? 0);
  const sourceBonus = /source|original/i.test(`${file.quality ?? ""} ${file.public_name ?? ""}`) ? 1e15 : 0;
  const progressiveBonus = /mp4|quicktime|webm/i.test(file.type ?? "") ? 1e12 : 0;
  return sourceBonus + progressiveBonus + area * 1e3 + (file.size ?? 0);
}

export function selectVimeoSource(video: VimeoVideo): { kind: "download" | "progressive" | "hls"; file: VimeoFile } {
  const downloads = (video.download ?? []).filter((file) => Boolean(file.link)).sort((a, b) => qualityScore(b) - qualityScore(a));
  const original = downloads.find((file) => /source|original/i.test(`${file.quality ?? ""} ${file.public_name ?? ""}`));
  if (original) return { kind: "download", file: original };
  if (downloads[0]) return { kind: "download", file: downloads[0] };

  const files = (video.files ?? []).filter((file) => Boolean(file.link));
  const progressive = files.filter((file) => !/mpegurl|m3u8/i.test(file.type ?? "")).sort((a, b) => qualityScore(b) - qualityScore(a));
  if (progressive[0]) return { kind: "progressive", file: progressive[0] };
  const hls = files.find((file) => /mpegurl|m3u8/i.test(`${file.type ?? ""} ${file.quality ?? ""}`));
  if (hls) return { kind: "hls", file: hls };
  throw new HttpError(422, "No source, progressive, or authenticated HLS file is available for this Vimeo video");
}

type VimeoPlayerConfig = {
  request?: {
    files?: {
      hls?: {
        default_cdn?: string;
        cdns?: Record<string, { avc_url?: string; url?: string }>;
      };
    };
  };
};

export type VimeoSource = {
  kind: "public_hls" | "download" | "progressive" | "hls";
  file: VimeoFile;
};

function publicHlsFromConfig(config: VimeoPlayerConfig): VimeoSource {
  const hls = config.request?.files?.hls;
  const cdns = hls?.cdns ?? {};
  const preferred = hls?.default_cdn ? cdns[hls.default_cdn] : undefined;
  const candidates = [preferred, ...Object.values(cdns)].filter((candidate) => candidate !== undefined);
  const rawUrl = candidates.map((candidate) => candidate.avc_url ?? candidate.url).find(Boolean);
  if (!rawUrl) throw new HttpError(422, "Vimeo's public player did not expose an HLS source");
  const url = validateVimeoCdnUrl(rawUrl);
  return {
    kind: "public_hls",
    file: {
      type: "application/vnd.apple.mpegurl",
      quality: "adaptive",
      link: url.toString(),
    },
  };
}

export function validateVimeoCdnUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || !(url.hostname === "vimeocdn.com" || url.hostname.endsWith(".vimeocdn.com"))) {
    throw new HttpError(400, "Vimeo's public player returned an unexpected media host");
  }
  return url;
}

export function parseVimeoPlayerConfigHtml(html: string): VimeoSource {
  if (html.length > 2_000_000) throw new HttpError(502, "Vimeo's public player response was unexpectedly large");
  const marker = "window.playerConfig";
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) throw new HttpError(422, "Vimeo's public player configuration is unavailable");
  const assignmentIndex = html.indexOf("=", markerIndex + marker.length);
  const scriptEnd = html.indexOf("</script>", assignmentIndex + 1);
  if (assignmentIndex < 0 || scriptEnd < 0) throw new HttpError(502, "Vimeo's public player configuration is malformed");
  const raw = html.slice(assignmentIndex + 1, scriptEnd).trim().replace(/;\s*$/, "");
  let config: VimeoPlayerConfig;
  try {
    config = JSON.parse(raw) as VimeoPlayerConfig;
  } catch {
    throw new HttpError(502, "Vimeo's public player configuration is invalid JSON");
  }
  return publicHlsFromConfig(config);
}

async function playerConfigFromFrame(page: Page, resolverOrigin: string, videoId: string): Promise<VimeoPlayerConfig> {
  const origin = new URL(resolverOrigin);
  if (origin.protocol !== "https:") throw new HttpError(500, "The public resolver origin must use HTTPS");
  await page.goto(`${origin.origin}/internal/vimeo-frame/${videoId}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  const iframe = await page.waitForSelector("#vimeo-player", { timeout: 10_000 });
  const frame = await iframe?.contentFrame();
  if (!frame) throw new HttpError(502, "Vimeo's public player frame did not load");
  await frame.waitForFunction(() => {
    const playerWindow = window as Window & { playerConfig?: VimeoPlayerConfig };
    return Boolean(playerWindow.playerConfig?.request?.files?.hls?.cdns);
  }, { timeout: 12_000 });
  const config = await frame.evaluate(() => {
    const playerWindow = window as Window & { playerConfig?: VimeoPlayerConfig };
    return playerWindow.playerConfig ?? null;
  });
  if (!config) throw new HttpError(422, "Vimeo's public player configuration is unavailable");
  return config;
}

export async function getVimeoPublicPlayerSource(
  browserBinding: BrowserRun,
  resolverOrigin: string,
  videoId: string,
): Promise<VimeoSource> {
  const result = (await getVimeoPublicPlayerSources(browserBinding, resolverOrigin, [videoId])).get(videoId);
  if (result && "source" in result) return result.source;
  throw new HttpError(422, result && "error" in result ? result.error : "Vimeo's public player HLS source is unavailable");
}

export type VimeoPlayerSourceResult =
  | { source: VimeoSource }
  | { error: string };

export async function getVimeoPublicPlayerSources(
  browserBinding: BrowserRun,
  resolverOrigin: string,
  videoIds: string[],
): Promise<Map<string, VimeoPlayerSourceResult>> {
  for (const videoId of videoIds) {
    if (!/^\d+$/.test(videoId)) throw new HttpError(400, "Invalid Vimeo video ID");
  }
  const results = new Map<string, VimeoPlayerSourceResult>();
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch(browserBinding);
    await Promise.all(videoIds.map(async (videoId) => {
      const page = await browser!.newPage();
      try {
        results.set(videoId, { source: publicHlsFromConfig(await playerConfigFromFrame(page, resolverOrigin, videoId)) });
      } catch (error) {
        results.set(videoId, {
          error: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
        });
      } finally {
        await page.close();
      }
    }));
    return results;
  } finally {
    if (browser) await browser.close();
  }
}

export async function resolveVimeoSource(
  video: VimeoVideo,
  browserBinding: BrowserRun,
  resolverOrigin: string,
): Promise<VimeoSource> {
  const id = numericVimeoId(video);
  if (isPubliclyPlayable(video)) {
    try {
      return await getVimeoPublicPlayerSource(browserBinding, resolverOrigin, id);
    } catch (error) {
      try {
        return selectVimeoSource(video);
      } catch {
        throw error;
      }
    }
  }
  return selectVimeoSource(video);
}

export async function getTextTracks(videoId: string, token: string): Promise<Array<Record<string, unknown>>> {
  const result = await vimeoGet<{ data?: Array<Record<string, unknown>> }>(`/videos/${videoId}/texttracks?per_page=100`, token);
  return result.data ?? [];
}

export function projectedAdaptiveBytes(video: VimeoVideo): number {
  const duration = Math.max(0, video.duration ?? 0);
  const shortEdge = Math.min(video.width ?? 0, video.height ?? 0);
  const mbps = shortEdge < 360 ? 0.9 : shortEdge < 540 ? 1.75 : shortEdge < 720 ? 3.55 : shortEdge < 1080 ? 6.75 : 12.75;
  return Math.ceil((duration * mbps * 1_000_000) / 8 * 1.08);
}

export function projectedSourceBytes(video: VimeoVideo): number {
  const duration = Math.max(0, video.duration ?? 0);
  const shortEdge = Math.min(video.width ?? 0, video.height ?? 0);
  const mbps = shortEdge < 360 ? 0.9 : shortEdge < 540 ? 1.8 : shortEdge < 720 ? 3.2 : shortEdge < 1080 ? 5.5 : 8;
  return Math.ceil((duration * mbps * 1_000_000) / 8 * 1.05);
}
