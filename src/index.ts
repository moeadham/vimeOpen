import { Hono } from "hono";
import type { Env, VideoRow, VersionRow } from "./types";
import { requireAccess } from "./access";
import { admin } from "./admin";
import { HttpError } from "./http";
import { playerHtml } from "./player";
import { serveMedia } from "./media";

export { FfmpegContainer } from "./container";
export { TranscodeWorkflow, VimeoImportWorkflow } from "./workflows";
export { ContainerProxy } from "@cloudflare/containers";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true, service: "vimeopen" }));

app.get("/internal/vimeo-frame/:id", (c) => {
  const id = c.req.param("id");
  if (!/^\d+$/.test(id)) throw new HttpError(400, "Invalid Vimeo video ID");
  const playerUrl = `https://player.vimeo.com/video/${id}?app_id=58479&autopause=0`;
  return c.html(
    `<!doctype html><html><head><meta name="referrer" content="strict-origin-when-cross-origin"><title>Vimeo source resolver</title></head><body><iframe id="vimeo-player" src="${playerUrl}" allow="autoplay; fullscreen; encrypted-media"></iframe></body></html>`,
    200,
    {
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-src https://player.vimeo.com; frame-ancestors 'none'",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
    },
  );
});

app.get("/video/:id", async (c) => {
  const id = c.req.param("id");
  if (!/^\d+$/.test(id) && !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, "Invalid video ID");
  const video = await c.env.DB.prepare("SELECT * FROM videos WHERE id=? AND published=1").bind(id).first<VideoRow>();
  if (!video?.current_version_id) throw new HttpError(404, "Video not found");
  const version = await c.env.DB.prepare("SELECT * FROM versions WHERE id=? AND video_id=? AND status='ready'")
    .bind(video.current_version_id, id).first<VersionRow>();
  if (!version) throw new HttpError(404, "Video not ready");
  return c.html(playerHtml(video, version, new URL(c.req.url).origin), 200, {
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "content-security-policy": "default-src 'none'; script-src 'self'; worker-src blob:; style-src 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data:; connect-src 'self'; frame-ancestors *",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-content-type-options": "nosniff",
  });
});

app.on(["GET", "HEAD"], "/media/:id/:version/*", async (c) => {
  const { id, version } = c.req.param();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[A-Za-z0-9_-]{1,128}$/.test(version)) throw new HttpError(400, "Invalid media path");
  const allowed = await c.env.DB.prepare("SELECT published FROM videos WHERE id=?").bind(id).first<{ published: number }>();
  if (!allowed?.published) throw new HttpError(404, "Video not found");
  const suffix = new URL(c.req.url).pathname.split(`/media/${id}/${version}/`)[1];
  if (!suffix || suffix.includes("..")) throw new HttpError(400, "Invalid media path");
  return serveMedia(c.req.raw, c.env, `streams/${id}/${version}/${suffix}`);
});

app.use("/admin/api/*", async (c, next) => {
  await requireAccess(c.req.raw, c.env);
  await next();
});
app.route("/admin/api", admin);

app.notFound(async (c) => {
  if (c.req.path.startsWith("/admin/") || c.req.path === "/admin") {
    await requireAccess(c.req.raw, c.env);
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

app.onError((error, c) => {
  const status = error instanceof HttpError ? error.status : error.name === "ZodError" ? 400 : 500;
  if (status >= 500) console.error("request_failed", { message: error.message, path: c.req.path });
  return c.json({ error: error.message }, status as 400);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(`
      UPDATE imports SET encrypted_token=NULL,token_iv=NULL,status=CASE WHEN status IN ('complete','cancelled') THEN status ELSE 'failed' END,
        error=CASE WHEN status IN ('complete','cancelled') THEN error ELSE 'Credential retention expired' END,updated_at=?
      WHERE expires_at <= ? AND encrypted_token IS NOT NULL
    `).bind(now, now).run();
  },
};
