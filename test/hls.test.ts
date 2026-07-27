import { describe, expect, it } from "vitest";
import { hlsReferences, resolveHlsReference } from "../src/hls";

describe("HLS output graph", () => {
  it("extracts variant, audio, caption, init, and segment references", () => {
    expect(hlsReferences(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/playlist.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,URI="captions/en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=1000
360p/playlist.m3u8
#EXT-X-MAP:URI="init.mp4"
segment-000000.m4s
`)).toEqual([
      "audio/playlist.m3u8",
      "captions/en.vtt",
      "360p/playlist.m3u8",
      "init.mp4",
      "segment-000000.m4s",
    ]);
  });

  it("resolves nested references within the assigned version", () => {
    const prefix = "streams/42/version/";
    expect(resolveHlsReference(`${prefix}360p/playlist.m3u8`, "init.mp4", prefix))
      .toBe(`${prefix}360p/init.mp4`);
    expect(() => resolveHlsReference(`${prefix}360p/playlist.m3u8`, "../../other/file", prefix)).toThrow();
    expect(() => resolveHlsReference(`${prefix}master.m3u8`, "https://example.com/file", prefix)).toThrow();
  });
});
