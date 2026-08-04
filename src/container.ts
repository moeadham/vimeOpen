import { Container, type OutboundHandler } from "@cloudflare/containers";
import type { Env } from "./types";
import { assertSafeId, HttpError } from "./http";
import { runWithImmediateDestroy } from "./container-lifecycle";

type OutputParams = { prefix: string; sourceKey: string };
type InputParams = { sourceKey: string };

function keyFromRequest(request: Request): string {
  return decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, ""));
}

const inputR2: OutboundHandler<Env, InputParams> = async (request, env, ctx) => {
  const key = keyFromRequest(request);
  if (key !== ctx.params.sourceKey) return new Response("Forbidden", { status: 403 });
  const object = await env.MEDIA.get(key, {
    ...(request.headers.has("range") ? { range: request.headers } : {}),
    onlyIf: request.headers,
  });
  if (!object) return new Response("Not found", { status: 404 });
  if (!("body" in object)) return new Response(null, { status: 304, headers: { etag: object.httpEtag } });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  if (request.headers.has("range") && object.range) {
    const offset = "offset" in object.range ? object.range.offset : 0;
    const length = "length" in object.range ? object.range.length : object.size;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(request.method === "HEAD" ? null : object.body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
};

const outputR2: OutboundHandler<Env, OutputParams> = async (request, env, ctx) => {
  const url = new URL(request.url);
  const key = keyFromRequest(request);
  if (key !== ctx.params.sourceKey && !key.startsWith(ctx.params.prefix)) {
    return new Response("Output key is outside this job", { status: 403 });
  }
  const action = url.searchParams.get("action");
  if (action === "create" && request.method === "POST") {
    const upload = await env.MEDIA.createMultipartUpload(key, {
      httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
    });
    return Response.json({ uploadId: upload.uploadId });
  }
  if (action === "part" && request.method === "PUT") {
    const uploadId = url.searchParams.get("uploadId");
    const partNumber = Number(url.searchParams.get("partNumber"));
    if (!uploadId || !Number.isSafeInteger(partNumber) || partNumber < 1 || !request.body) {
      return new Response("Invalid multipart part", { status: 400 });
    }
    const part = await env.MEDIA.resumeMultipartUpload(key, uploadId).uploadPart(partNumber, request.body);
    return Response.json(part);
  }
  if (action === "complete" && request.method === "POST") {
    const uploadId = url.searchParams.get("uploadId");
    if (!uploadId) return new Response("Missing uploadId", { status: 400 });
    const body = await request.json<{ parts: R2UploadedPart[] }>();
    const object = await env.MEDIA.resumeMultipartUpload(key, uploadId).complete(body.parts);
    return Response.json({ key: object.key, size: object.size, etag: object.httpEtag });
  }
  if (request.method === "PUT" && request.body) {
    const object = await env.MEDIA.put(key, request.body, {
      httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
      customMetadata: { containerId: ctx.containerId },
    });
    return Response.json({ key: object.key, size: object.size, etag: object.httpEtag });
  }
  return new Response("Unsupported output operation", { status: 405 });
};

export class FfmpegContainer extends Container<Env> {
  defaultPort = 8080;
  // This is an encoder, not an application server. The normal path destroys
  // the instance as soon as FFmpeg returns. This short timer is only a crash
  // fallback for an interrupted Worker/Workflow request.
  sleepAfter = "10s";
  enableInternet = true;

  override async onActivityExpired(): Promise<void> {
    // Container's default idle action is SIGTERM, which Cloudflare may allow
    // up to 15 minutes before SIGKILL. Batch encoders have no useful idle work,
    // so force teardown instead.
    await this.destroy();
  }

  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (request.method === "POST" && pathname === "/destroy") {
      await this.destroy();
      return new Response(null, { status: 204 });
    }
    if (request.method !== "POST" || pathname !== "/encode") {
      return new Response("Not found", { status: 404 });
    }
    const job = await request.clone().json<{ videoId: string; versionId: string; sourceKey: string }>();
    const videoId = assertSafeId(job.videoId, "video ID");
    const versionId = assertSafeId(job.versionId, "version ID");
    const sourceKey = `sources/${videoId}/${versionId}/original`;
    if (job.sourceKey !== sourceKey) throw new HttpError(400, "Invalid source key");
    return runWithImmediateDestroy(async () => {
      await this.setOutboundByHosts({
        "input.r2": { method: "inputR2", params: { sourceKey } },
        "output.r2": { method: "outputR2", params: { prefix: `streams/${videoId}/${versionId}/`, sourceKey } },
      });
      await this.startAndWaitForPorts({
        ports: [8080],
        cancellationOptions: { portReadyTimeoutMS: 120_000 },
        startOptions: { enableInternet: true, labels: { videoId, versionId } },
      });
      const upstream = await this.containerFetch(request, 8080);
      const body = await upstream.arrayBuffer();
      return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
    }, () => this.destroy(), { videoId, versionId });
  }
}

// Assign through Container's inherited static setter so the package registers
// the named handlers used by setOutboundByHosts at runtime.
FfmpegContainer.outboundHandlers = { inputR2, outputR2 };
