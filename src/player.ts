import type { VideoRow, VersionRow } from "./types";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

export function playerHtml(video: VideoRow, version: VersionRow, baseUrl: string): string {
  const config = {
    id: video.id,
    title: video.title,
    manifest: `${baseUrl}/media/${video.id}/${version.id}/master.m3u8`,
    poster: version.poster_key ? `${baseUrl}/media/${video.id}/${version.id}/poster.jpg` : null,
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>${escapeHtml(video.title)}</title>
<style>
html,body{width:100%;height:100%;margin:0;background:transparent;overflow:hidden}
#frame{position:relative;width:100%;height:100%;background:transparent}
video{display:block;width:100%;height:100%;object-fit:contain;background:transparent}
#error{display:none;position:absolute;inset:0;place-items:center;padding:1rem;color:#fff;background:#111;font:14px system-ui;text-align:center}
</style>
</head>
<body>
<div id="frame"><video id="video" playsinline preload="metadata"
  data-video-id="${escapeHtml(config.id)}"
  data-title="${escapeHtml(config.title)}"
  data-manifest="${escapeHtml(config.manifest)}"
  data-poster="${escapeHtml(config.poster ?? "")}"></video><div id="error"></div></div>
<script src="/hls.min.js"></script>
<script type="module" src="/player-20260727c.js"></script>
</body>
</html>`;
}
