import { describe, expect, it } from "vitest";
import { playerHtml } from "../src/player";
import type { VideoRow, VersionRow } from "../src/types";

describe("player document", () => {
  it("passes configuration through escaped data attributes without inline script", () => {
    const video = { id: "123", title: `Square "demo" <video>` } as VideoRow;
    const version = { id: "version-1", poster_key: "poster.jpg" } as VersionRow;

    const html = playerHtml(video, version, "https://video.example");

    expect(html).toContain('data-video-id="123"');
    expect(html).toContain('data-title="Square &quot;demo&quot; &lt;video&gt;"');
    expect(html).toContain('data-manifest="https://video.example/media/123/version-1/master.m3u8"');
    expect(html).toContain('src="/player-20260727c.js"');
    expect(html).not.toContain("__VIMEOPEN__");
  });
});
