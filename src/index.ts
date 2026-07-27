import { Hono } from "hono";
import type { Env } from "./types";
import { requireAccess } from "./access";
import { admin } from "./admin";
import { HttpError } from "./http";
import { expireImportCredentials } from "./maintenance";
import { registerPlaybackRoutes } from "./playback-routes";

export { FfmpegContainer } from "./container";
export { TranscodeWorkflow, VimeoImportWorkflow } from "./workflows";
export { ContainerProxy } from "@cloudflare/containers";

const app = new Hono<{ Bindings: Env }>();

registerPlaybackRoutes(app);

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
    await expireImportCredentials(env);
  },
};
