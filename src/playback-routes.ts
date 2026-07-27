import { Hono } from "hono";
import type { Env, VideoRow, VersionRow } from "./types";
import { HttpError } from "./http";
import { serveMedia } from "./media";
import { playerHtml } from "./player";

type PlaybackBindings = Pick<Env, "ASSETS" | "DB" | "MEDIA">;

export function registerPlaybackRoutes<T extends PlaybackBindings>(
  app: Hono<{ Bindings: T }>,
): void {
  app.get("/health", (c) => c.json({ ok: true, service: "vimeopen" }));

  app.get("/video/:id", async (c) => {
    const id = c.req.param("id");
    if (!/^\d+$/.test(id) && !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw new HttpError(400, "Invalid video ID");
    }
    const video = await c.env.DB.prepare("SELECT * FROM videos WHERE id=? AND published=1")
      .bind(id).first<VideoRow>();
    if (!video?.current_version_id) throw new HttpError(404, "Video not found");
    const version = await c.env.DB.prepare(
      "SELECT * FROM versions WHERE id=? AND video_id=? AND status='ready'",
    ).bind(video.current_version_id, id).first<VersionRow>();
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
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[A-Za-z0-9_-]{1,128}$/.test(version)) {
      throw new HttpError(400, "Invalid media path");
    }
    const allowed = await c.env.DB.prepare("SELECT published FROM videos WHERE id=?")
      .bind(id).first<{ published: number }>();
    if (!allowed?.published) throw new HttpError(404, "Video not found");
    const suffix = new URL(c.req.url).pathname.split(`/media/${id}/${version}/`)[1];
    if (!suffix || suffix.includes("..")) throw new HttpError(400, "Invalid media path");
    return serveMedia(c.req.raw, c.env, `streams/${id}/${version}/${suffix}`);
  });
}
