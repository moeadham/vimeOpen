import { Hono } from "hono";
import type { Env } from "./types";
import { HttpError } from "./http";
import { expireImportCredentials } from "./maintenance";
import { registerPlaybackRoutes } from "./playback-routes";

type PlaybackEnv = Pick<Env, "ASSETS" | "DB" | "MEDIA">;

const app = new Hono<{ Bindings: PlaybackEnv }>();

registerPlaybackRoutes(app);

app.all("/admin", (c) => c.json({ error: "Admin and encoding are disabled in playback-only mode" }, 404));
app.all("/admin/*", (c) => c.json({ error: "Admin and encoding are disabled in playback-only mode" }, 404));

app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

app.onError((error, c) => {
  const status = error instanceof HttpError ? error.status : 500;
  if (status >= 500) console.error("request_failed", { message: error.message, path: c.req.path });
  return c.json({ error: error.message }, status as 400);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: PlaybackEnv): Promise<void> {
    await expireImportCredentials(env);
  },
};
