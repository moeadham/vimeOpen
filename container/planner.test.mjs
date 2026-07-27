import test from "node:test";
import assert from "node:assert/strict";
import { normalizedProbe, planRenditions } from "./planner.mjs";

function input(width, height, fps = "30/1", rotation = 0, sar = "1:1") {
  return normalizedProbe({
    streams: [
      { codec_type: "video", width, height, avg_frame_rate: fps, sample_aspect_ratio: sar,
        side_data_list: rotation ? [{ rotation }] : [] },
      { codec_type: "audio" },
    ],
    format: { duration: "60" },
  });
}

test("square produces square ladder", () => {
  assert.deepEqual(planRenditions(input(1080, 1080)).map(({ width, height }) => [width, height]),
    [[360, 360], [540, 540], [720, 720], [1080, 1080]]);
});

test("portrait 9:16 produces portrait ladder", () => {
  assert.deepEqual(planRenditions(input(1080, 1920)).map(({ width, height }) => [width, height]),
    [[360, 640], [540, 960], [720, 1280], [1080, 1920]]);
});

test("landscape 4:3 preserves aspect", () => {
  assert.deepEqual(planRenditions(input(1440, 1080)).map(({ width, height }) => [width, height]),
    [[480, 360], [720, 540], [960, 720], [1440, 1080]]);
});

test("portrait 4:5 preserves aspect", () => {
  assert.deepEqual(planRenditions(input(1080, 1350)).map(({ width, height }) => [width, height]),
    [[360, 450], [540, 674], [720, 900], [1080, 1350]]);
});

test("rotation is physically reflected in display dimensions", () => {
  const probe = input(1920, 1080, "60/1", 90);
  assert.equal(probe.displayWidth, 1080);
  assert.equal(probe.displayHeight, 1920);
  assert.deepEqual(planRenditions(probe).at(-1), {
    name: "1080p", width: 1080, height: 1920, fps: 60, targetBitrate: 8_000_000, maxBitrate: 9_600_000,
  });
});

test("between levels includes exact source-sized top rendition", () => {
  assert.deepEqual(planRenditions(input(800, 1000)).map(({ width, height }) => [width, height]),
    [[360, 450], [540, 674], [720, 900], [800, 1000]]);
});

test("below 360 gets one native rendition", () => {
  assert.deepEqual(planRenditions(input(240, 320)).map(({ width, height }) => [width, height]), [[240, 320]]);
});

test("non-square pixels are normalized before planning", () => {
  const probe = input(720, 576, "25/1", 0, "16:15");
  assert.equal(probe.displayWidth, 768);
  assert.equal(probe.displayHeight, 576);
});
