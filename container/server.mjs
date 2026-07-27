import { createServer } from "node:http";
import { mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { spawn } from "node:child_process";
import { normalizedProbe, planRenditions, variantFilter } from "./planner.mjs";

const PORT = 8080;
const CHUNK = 16 * 1024 * 1024;

function safe(value, label) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32_000); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} exited ${code}: ${stderr}`)));
  });
}

async function multipartStreamToR2(readable, key, contentType) {
  const create = await fetch(`http://output.r2/${encodePath(key)}?action=create`, {
    method: "POST",
    headers: { "content-type": contentType || "application/octet-stream" },
  });
  if (!create.ok) throw new Error(`Could not start source upload: ${await create.text()}`);
  const { uploadId } = await create.json();
  const parts = [];
  let buffered = new Uint8Array(0);
  let partNumber = 1;
  for await (const raw of readable) {
    const value = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (value.byteLength) {
      const merged = new Uint8Array(buffered.byteLength + value.byteLength);
      merged.set(buffered);
      merged.set(value, buffered.byteLength);
      buffered = merged;
    }
    while (buffered.byteLength >= CHUNK) {
      const length = CHUNK;
      const chunk = buffered.slice(0, length);
      buffered = buffered.slice(length);
      const uploaded = await fetch(`http://output.r2/${encodePath(key)}?action=part&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`, {
        method: "PUT", body: chunk,
      });
      if (!uploaded.ok) throw new Error(`Source part ${partNumber} failed: ${await uploaded.text()}`);
      parts.push(await uploaded.json());
      partNumber += 1;
    }
  }
  if (buffered.byteLength) {
    const uploaded = await fetch(`http://output.r2/${encodePath(key)}?action=part&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`, {
      method: "PUT", body: buffered,
    });
    if (!uploaded.ok) throw new Error(`Source part ${partNumber} failed: ${await uploaded.text()}`);
    parts.push(await uploaded.json());
  }
  const complete = await fetch(`http://output.r2/${encodePath(key)}?action=complete&uploadId=${encodeURIComponent(uploadId)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parts }),
  });
  if (!complete.ok) throw new Error(`Could not finish source upload: ${await complete.text()}`);
}

async function streamSourceToR2(sourceUrl, key) {
  const response = await fetch(sourceUrl, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`Source download failed (${response.status})`);
  await multipartStreamToR2(response.body, key, response.headers.get("content-type"));
}

async function remuxHlsToR2(sourceUrl, key) {
  const child = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "warning", "-nostdin", "-i", sourceUrl, "-c", "copy",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32_000); });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`HLS remux exited ${code}: ${stderr}`)));
  });
  await Promise.all([multipartStreamToR2(child.stdout, key, "video/mp4"), exited]);
}

function encodePath(key) {
  return key.split("/").map(encodeURIComponent).join("/");
}

async function putFile(file, key, contentType) {
  const body = await readFile(file);
  const response = await fetch(`http://output.r2/${encodePath(key)}`, {
    method: "PUT", headers: { "content-type": contentType, "content-length": String(body.byteLength) }, body,
  });
  if (!response.ok) throw new Error(`R2 upload failed for ${key}: ${await response.text()}`);
}

async function walk(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await walk(path));
    else result.push(path);
  }
  return result;
}

async function segmentUploader(root, prefix, stopped) {
  const uploaded = new Set();
  while (!stopped.value) {
    const files = await walk(root).catch(() => []);
    for (const file of files) {
      // HLS segments are atomically renamed into place by FFmpeg's temp_file
      // flag. FFmpeg writes init.mp4 in place, so uploading it here can race
      // the muxer and persist a partial (or zero-byte) initialization segment.
      // Leave init files for the final upload after every encoder has exited.
      if (uploaded.has(file) || !file.endsWith(".m4s")) continue;
      await putFile(file, `${prefix}${relative(root, file)}`, "video/iso.segment");
      uploaded.add(file);
      await unlink(file);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return uploaded;
}

function masterManifest(renditions, hasAudio, captions = []) {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  if (hasAudio) lines.push('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Stereo",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="und",URI="audio/playlist.m3u8"');
  for (const caption of captions) {
    const label = String(caption.label).replace(/["\r\n]/g, "");
    lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${label}",LANGUAGE="${caption.language}",DEFAULT=${caption.default ? "YES" : "NO"},AUTOSELECT=YES,FORCED=NO,URI="captions/${caption.language}.vtt"`);
  }
  for (const rendition of renditions) {
    const audio = hasAudio ? 128_000 : 0;
    const attrs = [
      `BANDWIDTH=${rendition.maxBitrate + audio}`,
      `AVERAGE-BANDWIDTH=${rendition.targetBitrate + audio}`,
      `RESOLUTION=${rendition.width}x${rendition.height}`,
      `FRAME-RATE=${rendition.fps.toFixed(3)}`,
      `CODECS="${hasAudio ? "avc1.64002a,mp4a.40.2" : "avc1.64002a"}"`,
      ...(hasAudio ? ['AUDIO="audio"'] : []),
      ...(captions.length ? ['SUBTITLES="subs"'] : []),
    ];
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, `${rendition.name}/playlist.m3u8`);
  }
  return `${lines.join("\n")}\n`;
}

async function encodeJob(job) {
  const videoId = safe(job.videoId, "video ID");
  const versionId = safe(job.versionId, "version ID");
  const sourceKey = `sources/${videoId}/${versionId}/original`;
  if (job.sourceKey !== sourceKey) throw new Error("Source key mismatch");
  if (job.sourceUrl) {
    if (job.sourceKind === "hls" || job.sourceKind === "public_hls") await remuxHlsToR2(job.sourceUrl, sourceKey);
    else await streamSourceToR2(job.sourceUrl, sourceKey);
  }

  const input = `http://input.r2/${encodePath(sourceKey)}`;
  const work = `/tmp/vimeopen-${versionId}`;
  const outputPrefix = `streams/${videoId}/${versionId}/`;
  await mkdir(work, { recursive: true });
  try {
    const probeResult = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", input]);
    const probe = normalizedProbe(JSON.parse(probeResult.stdout));
    const renditions = planRenditions(probe);
    if (!renditions.length) throw new Error("No valid rendition could be planned");
    for (const rendition of renditions) await mkdir(join(work, rendition.name), { recursive: true });
    if (probe.hasAudio) await mkdir(join(work, "audio"), { recursive: true });

    const stopped = { value: false };
    const uploader = segmentUploader(work, outputPrefix, stopped);
    const encoders = renditions.map((rendition) => {
      const gop = Math.max(1, Math.round(rendition.fps * 4));
      return run("ffmpeg", [
        "-hide_banner", "-loglevel", "warning", "-nostdin", "-noautorotate", "-i", input,
        "-map_metadata", "-1", "-map", "0:v:0", "-an",
        "-vf", variantFilter(probe, rendition),
        "-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-level:v", "4.2", "-pix_fmt", "yuv420p",
        "-b:v", String(rendition.targetBitrate), "-maxrate", String(rendition.maxBitrate),
        "-bufsize", String(rendition.maxBitrate * 2), "-sc_threshold", "0", "-g", String(gop), "-keyint_min", String(gop),
        "-force_key_frames", "expr:gte(t,n_forced*4)",
        "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
        "-hls_flags", "independent_segments+temp_file", "-hls_fmp4_init_filename", "init.mp4",
        "-hls_segment_filename", join(work, rendition.name, "segment-%06d.m4s"),
        join(work, rendition.name, "playlist.m3u8"),
      ]);
    });
    if (probe.hasAudio) {
      encoders.push(run("ffmpeg", [
        "-hide_banner", "-loglevel", "warning", "-nostdin", "-i", input, "-map_metadata", "-1", "-map", "0:a:0", "-vn",
        "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k", "-ar", "48000", "-ac", "2",
        "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
        "-hls_flags", "independent_segments+temp_file", "-hls_fmp4_init_filename", "init.mp4",
        "-hls_segment_filename", join(work, "audio", "segment-%06d.m4s"), join(work, "audio", "playlist.m3u8"),
      ]));
    }
    const poster = run("ffmpeg", [
      "-hide_banner", "-loglevel", "warning", "-nostdin", "-noautorotate", "-ss", String(Math.min(1, probe.duration / 10)),
      "-i", input, "-map_metadata", "-1", "-frames:v", "1", "-vf", `${variantFilter(probe, {
        width: probe.displayWidth, height: probe.displayHeight, fps: 1,
      })}`, "-q:v", "2", join(work, "poster.jpg"),
    ]);
    await Promise.all([...encoders, poster]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    stopped.value = true;
    await uploader;

    await writeFile(join(work, "master.m3u8"), masterManifest(renditions, probe.hasAudio, job.captions));
    const remaining = await walk(work);
    for (const file of remaining) {
      const rel = relative(work, file);
      const type = file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : file.endsWith(".jpg") ? "image/jpeg" : file.endsWith(".mp4") ? "video/mp4" : "application/octet-stream";
      await putFile(file, `${outputPrefix}${rel}`, type);
    }
    return {
      masterKey: `${outputPrefix}master.m3u8`,
      posterKey: `${outputPrefix}poster.jpg`,
      width: probe.displayWidth,
      height: probe.displayHeight,
      duration: probe.duration,
      fps: probe.fps,
      renditions,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200).end("ok");
    return;
  }
  if (request.method !== "POST" || request.url !== "/encode") {
    response.writeHead(404).end("not found");
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await encodeJob(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (error) {
    console.error("encode_failed", { message: error instanceof Error ? error.message : String(error) });
    response.writeHead(500, { "content-type": "application/json" })
      .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
});

server.listen(PORT, "0.0.0.0");
