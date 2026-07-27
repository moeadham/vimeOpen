const LEVELS = [
  { short: 360, fpsCap: 30, target30: 800_000, max30: 1_000_000, target60: 800_000, max60: 1_000_000 },
  { short: 540, fpsCap: 30, target30: 1_600_000, max30: 2_000_000, target60: 1_600_000, max60: 2_000_000 },
  { short: 720, fpsCap: 60, target30: 3_200_000, max30: 3_800_000, target60: 4_500_000, max60: 5_400_000 },
  { short: 1080, fpsCap: 60, target30: 5_500_000, max30: 6_600_000, target60: 8_000_000, max60: 9_600_000 },
];

export function fraction(value) {
  if (!value || value === "0/0") return 0;
  const [numerator, denominator = "1"] = String(value).split(/[/:]/).map(Number);
  return denominator ? numerator / denominator : 0;
}

export function normalizedProbe(probe) {
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error("Input has no video stream");
  const rotation = normalizeRotation(
    video.side_data_list?.find((item) => Number.isFinite(Number(item.rotation)))?.rotation
      ?? video.tags?.rotate
      ?? 0,
  );
  const sar = fraction(video.sample_aspect_ratio) || 1;
  let width = Math.round(Number(video.width) * sar);
  let height = Number(video.height);
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];
  const fps = fraction(video.avg_frame_rate) || fraction(video.r_frame_rate) || 30;
  return {
    codedWidth: Number(video.width),
    codedHeight: Number(video.height),
    displayWidth: even(width),
    displayHeight: even(height),
    sar,
    rotation,
    fps,
    hasAudio: probe.streams.some((stream) => stream.codec_type === "audio"),
    duration: Number(probe.format?.duration || video.duration || 0),
  };
}

export function normalizeRotation(value) {
  const rotation = ((Math.round(Number(value) / 90) * 90) % 360 + 360) % 360;
  return [0, 90, 180, 270].includes(rotation) ? rotation : 0;
}

export function even(value) {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function dimensionsForShortEdge(width, height, shortEdge) {
  if (width === height) return { width: even(shortEdge), height: even(shortEdge) };
  if (width > height) return { width: even(shortEdge * width / height), height: even(shortEdge) };
  return { width: even(shortEdge), height: even(shortEdge * height / width) };
}

function bitrateLevel(shortEdge) {
  return LEVELS.find((level) => shortEdge <= level.short) ?? LEVELS.at(-1);
}

export function planRenditions(input) {
  const sourceShort = Math.min(input.displayWidth, input.displayHeight);
  const chosen = LEVELS.filter((level) => level.short <= sourceShort);
  const shortEdges = sourceShort < 360 ? [sourceShort] : chosen.map((level) => level.short);
  if (sourceShort >= 360 && !LEVELS.some((level) => level.short === sourceShort)) shortEdges.push(sourceShort);
  return [...new Set(shortEdges)].sort((a, b) => a - b).map((short) => {
    const dimensions = dimensionsForShortEdge(input.displayWidth, input.displayHeight, short);
    const level = bitrateLevel(short);
    const fps = Math.min(input.fps, level.fpsCap);
    const use60 = fps > 30.5;
    return {
      name: short === sourceShort && !LEVELS.some((item) => item.short === short) ? `source-${dimensions.height}p` : `${short}p`,
      ...dimensions,
      fps: Math.round(fps * 1000) / 1000,
      targetBitrate: use60 ? level.target60 : level.target30,
      maxBitrate: use60 ? level.max60 : level.max30,
    };
  });
}

export function normalizationFilter(input) {
  const filters = [];
  if (Math.abs(input.sar - 1) > 0.0001) filters.push("scale=trunc(iw*sar/2)*2:ih");
  filters.push("setsar=1");
  if (input.rotation === 90) filters.push("transpose=clock");
  else if (input.rotation === 180) filters.push("hflip", "vflip");
  else if (input.rotation === 270) filters.push("transpose=cclock");
  return filters.join(",");
}

export function variantFilter(input, rendition) {
  return `${normalizationFilter(input)},scale=${rendition.width}:${rendition.height}:flags=lanczos,setsar=1,fps=${rendition.fps}`;
}
