// Client for vimeOpen's admin upload API, authenticated with a Cloudflare Access service token.
// Used by scripts/upload.mjs; kept free of process/argv access so it can be tested with a fake fetch.

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_DURATION_SECONDS = 15 * 60;
const VIDEO_ID = /^[A-Za-z0-9_-]{1,128}$/;

const CONTENT_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
};

export function contentTypeFor(filename) {
  const match = /\.[^./\\]+$/.exec(filename.toLowerCase());
  return (match && CONTENT_TYPES[match[0]]) || "application/octet-stream";
}

export function normalizeOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("VIMEOPEN_ORIGIN must be an HTTPS origin without a path, query, or fragment");
  }
  return url.origin;
}

export function validateUploadRequest({ videoId, size, durationSeconds }) {
  if (!VIDEO_ID.test(videoId)) throw new Error("Video ID must be 1-128 letters, digits, underscores or hyphens");
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("File is empty");
  if (size > MAX_UPLOAD_BYTES) throw new Error("Uploads are limited to 2 GiB");
  if (!(durationSeconds > 0)) throw new Error("Duration must be a positive number of seconds");
  if (durationSeconds > MAX_DURATION_SECONDS) throw new Error("Uploads are limited to 15 minutes");
}

export class VimeOpenClient {
  constructor({ origin, clientId, clientSecret, fetch: fetchImpl = globalThis.fetch }) {
    if (!clientId || !clientSecret) throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are required");
    this.origin = normalizeOrigin(origin);
    this.headers = { "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret };
    this.fetch = fetchImpl;
  }

  async request(path, { method = "GET", json, body } = {}) {
    const headers = { ...this.headers };
    if (json !== undefined) headers["content-type"] = "application/json";
    const response = await this.fetch(`${this.origin}/admin/api${path}`, {
      method,
      headers,
      body: json !== undefined ? JSON.stringify(json) : body,
      redirect: "manual",
    });
    // Access answers an unauthenticated request with a redirect to its login page, not a 401.
    if (response.status >= 300 && response.status < 400) {
      const error = new Error(`Cloudflare Access did not accept the service token for ${this.origin} (redirected to login)`);
      error.status = 401;
      throw error;
    }
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text.slice(0, 300) };
    }
    if (!response.ok) {
      const error = new Error(`${method} ${path} failed with HTTP ${response.status}: ${data.error ?? text.slice(0, 300)}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  getVideo(videoId) {
    return this.request(`/videos/${encodeURIComponent(videoId)}`);
  }

  publish(videoId) {
    return this.request(`/videos/${encodeURIComponent(videoId)}/publish`, { method: "POST" });
  }
}

async function withRetries(attempts, sleep, action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      const retryable = error.status === undefined || error.status >= 500 || error.status === 429;
      if (!retryable || attempt >= attempts) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

/**
 * Upload one file, wait for its transcode, and optionally publish it.
 * readChunk(offset, length) must resolve to the file bytes in that range.
 */
export async function uploadVideo({
  client,
  videoId,
  filename,
  size,
  durationSeconds,
  readChunk,
  contentType = contentTypeFor(filename),
  title = "",
  replace = false,
  publish = false,
  wait = true,
  timeoutMs = 60 * 60 * 1000,
  pollIntervalMs = 10_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  log = () => {},
}) {
  validateUploadRequest({ videoId, size, durationSeconds });
  if (publish && !wait) throw new Error("Publishing requires waiting for the transcode to finish");

  const created = await client.request("/uploads", {
    method: "POST",
    json: { videoId, filename, contentType, size, durationSeconds, title, replace },
  });
  const { uploadId, versionId, partSize } = created;
  const partCount = Math.ceil(size / partSize);
  log(`Uploading ${filename} as ${videoId} (version ${versionId}) in ${partCount} part(s)`);

  for (let index = 0; index < partCount; index += 1) {
    const offset = index * partSize;
    const chunk = await readChunk(offset, Math.min(partSize, size - offset));
    await withRetries(4, sleep, () =>
      client.request(`/uploads/${uploadId}/parts/${index + 1}`, { method: "PUT", body: chunk }));
    log(`Uploaded part ${index + 1}/${partCount}`);
  }
  await client.request(`/uploads/${uploadId}/complete`, { method: "POST" });
  log("Upload complete; transcoding");

  const result = { videoId, versionId, status: "queued", published: false, iframeUrl: `${client.origin}/video/${videoId}` };
  if (!wait) return result;

  const deadline = now() + timeoutMs;
  let lastStatus = "";
  for (;;) {
    const detail = await withRetries(4, sleep, () => client.getVideo(videoId));
    const version = detail.versions?.find((item) => item.id === versionId);
    if (!version) throw new Error(`Version ${versionId} of ${videoId} disappeared`);
    if (version.status !== lastStatus) log(`Transcode status: ${version.status}`);
    lastStatus = version.status;
    result.status = version.status;
    result.published = Boolean(detail.video?.published);
    if (detail.iframeUrl) result.iframeUrl = detail.iframeUrl;
    if (version.status === "ready") break;
    if (version.status === "failed") throw new Error(`Transcode failed: ${version.error ?? "unknown error"}`);
    if (now() >= deadline) throw new Error(`Timed out waiting for ${videoId} to transcode (last status: ${version.status})`);
    await sleep(pollIntervalMs);
  }

  if (publish && !result.published) {
    await client.publish(videoId);
    result.published = true;
    log("Published");
  }
  return result;
}
