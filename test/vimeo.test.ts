import { describe, expect, it } from "vitest";
import {
  isPubliclyPlayable,
  numericVimeoId,
  parseVimeoPlayerConfigHtml,
  projectedAdaptiveBytes,
  projectedSourceBytes,
  selectVimeoSource,
} from "../src/vimeo";
import type { VimeoVideo } from "../src/types";

const base: VimeoVideo = {
  uri: "/videos/123456789",
  width: 1080,
  height: 1920,
  duration: 120,
  privacy: { view: "anybody", embed: "public" },
};

describe("Vimeo import metadata", () => {
  it("preserves the numeric Vimeo ID exactly", () => {
    expect(numericVimeoId(base)).toBe("123456789");
  });

  it("publishes only public and publicly embeddable videos", () => {
    expect(isPubliclyPlayable(base)).toBe(true);
    expect(isPubliclyPlayable({ ...base, privacy: { view: "password", embed: "public" } })).toBe(false);
    expect(isPubliclyPlayable({ ...base, privacy: { view: "anybody", embed: "private" } })).toBe(false);
    expect(isPubliclyPlayable({ ...base, privacy: { view: "anybody", embed: "whitelist" } })).toBe(false);
  });

  it("selects original, then progressive, then HLS", () => {
    expect(selectVimeoSource({
      ...base,
      download: [
        { quality: "hd", link: "https://example/hd.mp4", width: 1920, height: 1080 },
        { quality: "source", link: "https://example/source.mov", width: 1080, height: 1920 },
      ],
    }).file.link).toContain("source");
    expect(selectVimeoSource({ ...base, files: [{ type: "video/mp4", link: "https://example/file.mp4" }] }).kind).toBe("progressive");
    expect(selectVimeoSource({ ...base, files: [{ type: "application/x-mpegURL", link: "https://example/master.m3u8" }] }).kind).toBe("hls");
  });

  it("produces a nonzero preflight adaptive storage estimate", () => {
    expect(projectedAdaptiveBytes(base)).toBeGreaterThan(100_000_000);
    expect(projectedSourceBytes(base)).toBeGreaterThan(10_000_000);
  });

  it("selects the default public-player AVC HLS CDN", () => {
    const source = parseVimeoPlayerConfigHtml(`<script>window.playerConfig = ${JSON.stringify({
      request: {
        files: {
          hls: {
            default_cdn: "primary",
            cdns: {
              primary: {
                avc_url: "https://vod-adaptive-ak.vimeocdn.com/signed/avc/playlist.m3u8",
                url: "https://vod-adaptive-ak.vimeocdn.com/signed/main/playlist.m3u8",
              },
            },
          },
        },
      },
    })};</script>`);
    expect(source.kind).toBe("public_hls");
    expect(source.file.link).toContain("/avc/");
  });

  it("rejects public-player media URLs outside Vimeo's CDN", () => {
    expect(() => parseVimeoPlayerConfigHtml(`<script>window.playerConfig = ${JSON.stringify({
      request: { files: { hls: { default_cdn: "bad", cdns: { bad: { avc_url: "https://example.com/master.m3u8" } } } } },
    })};</script>`)).toThrow(/unexpected media host/);
  });
});
