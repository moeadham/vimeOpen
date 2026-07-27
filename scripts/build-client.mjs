import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("public", { recursive: true });
await build({
  entryPoints: {
    "player-20260727c": "client/player.ts",
    "admin-20260727c": "client/admin.ts",
  },
  outdir: "public",
  bundle: true,
  format: "esm",
  target: ["es2022"],
  minify: true,
  sourcemap: false,
});
await copyFile("node_modules/hls.js/dist/hls.min.js", "public/hls.min.js");
