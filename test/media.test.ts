import { describe, expect, it, vi } from "vitest";
import { serveMedia } from "../src/media";
import type { Env } from "../src/types";

describe("versioned media responses", () => {
  it("passes the request headers to R2 for byte ranges and returns 206", async () => {
    const get = vi.fn(async (_key: string, options: R2GetOptions) => ({
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(100));
          controller.close();
        },
      }),
      size: 1_000,
      range: { offset: 0, length: 100 },
      httpEtag: '"etag"',
      writeHttpMetadata() {},
    }));
    const env = { MEDIA: { get } } as unknown as Env;
    const request = new Request("https://example.test/media/video/version/segment.m4s", {
      headers: { range: "bytes=0-99" },
    });

    const response = await serveMedia(request, env, "streams/video/version/segment.m4s");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(get.mock.calls[0]?.[1]?.range).toBe(request.headers);
  });

  it("returns 200 for a full object even when R2 includes full-range metadata", async () => {
    const env = {
      MEDIA: {
        get: vi.fn(async () => ({
          body: new ReadableStream(),
          size: 501,
          range: { offset: 0, length: 501 },
          httpEtag: '"etag"',
          writeHttpMetadata() {},
        })),
      },
    } as unknown as Env;

    const response = await serveMedia(
      new Request("https://example.test/media/video/version/master.m3u8"),
      env,
      "streams/video/version/master.m3u8",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
  });
});
