import { describe, expect, it, vi } from "vitest";
import { runWithImmediateDestroy } from "../src/container-lifecycle";

describe("FFmpeg container lifecycle", () => {
  it("destroys the instance after a successful encode", async () => {
    const destroy = vi.fn(async () => undefined);

    await expect(runWithImmediateDestroy(async () => "ready", destroy, { versionId: "v1" })).resolves.toBe("ready");
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("destroys the instance after a failed encode without replacing the encode error", async () => {
    const encodeError = new Error("ffmpeg failed");
    const destroy = vi.fn(async () => {
      throw new Error("destroy failed");
    });
    const log = vi.fn();

    await expect(runWithImmediateDestroy(async () => {
      throw encodeError;
    }, destroy, { versionId: "v1" }, log)).rejects.toBe(encodeError);
    expect(destroy).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("ffmpeg_container_destroy_failed", {
      versionId: "v1",
      message: "destroy failed",
    });
  });

  it("does not repeat a completed encode when the first destroy call fails", async () => {
    const operation = vi.fn(async () => ({ status: "ready" }));
    const destroy = vi.fn(async () => {
      throw new Error("temporary platform error");
    });

    await expect(runWithImmediateDestroy(operation, destroy, { versionId: "v1" }, vi.fn())).resolves.toEqual({ status: "ready" });
    expect(operation).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });
});
