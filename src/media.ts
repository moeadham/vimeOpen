import type { Env } from "./types";
import { HttpError } from "./http";

const mimeByExtension: Record<string, string> = {
  m3u8: "application/vnd.apple.mpegurl",
  m4s: "video/iso.segment",
  mp4: "video/mp4",
  vtt: "text/vtt; charset=utf-8",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export async function serveMedia(request: Request, env: Pick<Env, "MEDIA">, key: string): Promise<Response> {
  const onlyIf = request.headers;
  const range = request.headers.get("range") ?? undefined;
  const object = await env.MEDIA.get(key, { onlyIf, ...(range ? { range: request.headers } : {}) });
  if (!object) throw new HttpError(404, "Media not found");
  if (!("body" in object)) {
    return new Response(null, { status: 304, headers: { etag: object.httpEtag } });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  const extension = key.split(".").pop()?.toLowerCase() ?? "";
  headers.set("content-type", mimeByExtension[extension] ?? "application/octet-stream");

  const r = object.range;
  if (range && r) {
    const start = "offset" in r ? r.offset : 0;
    const length = "length" in r ? r.length : object.size;
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(request.method === "HEAD" ? null : object.body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}
