import { describe, expect, it } from "vitest";
import { VimeOpenClient, uploadVideo } from "../scripts/upload-lib.mjs";

const ORIGIN = "https://video.example.com";
const PART_SIZE = 4;

interface FakeOptions {
  statuses?: string[];
  failPartOnce?: number;
  failPartStatus?: number;
  redirect?: boolean;
  error?: string;
}

// In-memory stand-in for the Worker's /admin/api upload routes behind Cloudflare Access.
function fakeVimeOpen(options: FakeOptions = {}) {
  const calls: string[] = [];
  const parts = new Map<number, Uint8Array>();
  const statuses = [...(options.statuses ?? ["queued", "ready"])];
  let failed = false;
  let published = false;
  let created: Record<string, unknown> | undefined;

  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const headers = init.headers as Record<string, string>;
    if (options.redirect || headers["cf-access-client-id"] !== "id" || headers["cf-access-client-secret"] !== "secret") {
      return new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/login" } });
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const path = url.pathname.replace("/admin/api", "");

    if (method === "POST" && path === "/uploads") {
      created = JSON.parse(String(init.body));
      return json({ uploadId: "up1", versionId: "ver1", partSize: PART_SIZE }, 201);
    }
    const part = /^\/uploads\/up1\/parts\/(\d+)$/.exec(path);
    if (method === "PUT" && part) {
      const number = Number(part[1]);
      if (options.failPartOnce === number && !failed) {
        failed = true;
        return json({ error: "boom" }, options.failPartStatus ?? 500);
      }
      parts.set(number, new Uint8Array(init.body as Uint8Array));
      return json({ partNumber: number, etag: `e${number}` });
    }
    if (method === "POST" && path === "/uploads/up1/complete") return json({ ok: true, versionId: "ver1" }, 202);
    if (method === "GET" && path === "/videos/clip-1") {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      return json({
        video: { id: "clip-1", published: published ? 1 : 0 },
        versions: [{ id: "ver1", status, error: status === "failed" ? options.error ?? "encode failed" : null }],
        iframeUrl: `${ORIGIN}/video/clip-1`,
      });
    }
    if (method === "POST" && path === "/videos/clip-1/publish") {
      published = true;
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  };

  const assembled = () => {
    const ordered = [...parts.entries()].sort(([a], [b]) => a - b).map(([, bytes]) => bytes);
    return Buffer.concat(ordered);
  };
  return { fetch, calls, assembled, created: () => created, published: () => published };
}

function run(fake: ReturnType<typeof fakeVimeOpen>, overrides: Partial<Parameters<typeof uploadVideo>[0]> = {}) {
  const source = Buffer.from("0123456789");
  const client = new VimeOpenClient({ origin: ORIGIN, clientId: "id", clientSecret: "secret", fetch: fake.fetch });
  return uploadVideo({
    client,
    videoId: "clip-1",
    filename: "clip.mp4",
    size: source.length,
    durationSeconds: 12.5,
    readChunk: async (offset, length) => source.subarray(offset, offset + length),
    sleep: async () => {},
    ...overrides,
  });
}

describe("scripted upload client", () => {
  it("uploads every part, waits for the transcode and publishes", async () => {
    const fake = fakeVimeOpen({ statuses: ["queued", "transcoding", "ready"] });
    const result = await run(fake, { publish: true, title: "Launch" });

    expect(fake.assembled().toString()).toBe("0123456789");
    expect(fake.created()).toMatchObject({
      videoId: "clip-1", filename: "clip.mp4", contentType: "video/mp4", size: 10, durationSeconds: 12.5, title: "Launch",
    });
    expect(fake.published()).toBe(true);
    expect(result).toEqual({
      videoId: "clip-1", versionId: "ver1", status: "ready", published: true, iframeUrl: `${ORIGIN}/video/clip-1`,
    });
  });

  it("retries a part after a server error but not after a client error", async () => {
    const retried = fakeVimeOpen({ failPartOnce: 2 });
    await run(retried);
    expect(retried.assembled().toString()).toBe("0123456789");

    const rejected = fakeVimeOpen({ failPartOnce: 2, failPartStatus: 413 });
    await expect(run(rejected)).rejects.toThrow(/HTTP 413/);
    expect(rejected.calls.filter((call) => call === "PUT /admin/api/uploads/up1/parts/2")).toHaveLength(1);
  });

  it("reports an Access login redirect as a rejected service token", async () => {
    const fake = fakeVimeOpen({ redirect: true });
    await expect(run(fake)).rejects.toThrow(/did not accept the service token/);
    expect(fake.calls).toHaveLength(1);
  });

  it("surfaces a failed transcode and does not publish", async () => {
    const fake = fakeVimeOpen({ statuses: ["queued", "failed"], error: "ffprobe: invalid data" });
    await expect(run(fake, { publish: true })).rejects.toThrow("Transcode failed: ffprobe: invalid data");
    expect(fake.published()).toBe(false);
  });

  it("rejects files over the manual-upload limits before contacting the server", async () => {
    const fake = fakeVimeOpen();
    await expect(run(fake, { durationSeconds: 15 * 60 + 1 })).rejects.toThrow(/15 minutes/);
    expect(fake.calls).toHaveLength(0);
  });
});
