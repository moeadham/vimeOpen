import { open, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { VimeOpenClient, contentTypeFor, uploadVideo } from "./upload-lib.mjs";

const usage = `Usage: npm run upload -- <file> --id <video-id> [options]

Uploads a video through the admin API with a Cloudflare Access service token,
waits for the transcode, and prints the result as JSON on stdout.

Options:
  --id <video-id>        Video ID for /video/<id> (letters, digits, _ and -)
  --title <title>        Title (defaults to the file name)
  --replace              Replace an existing video with this ID
  --publish              Publish once the transcode is ready
  --no-wait              Return after the upload instead of waiting for the transcode
  --duration <seconds>   Duration; read with ffprobe when omitted
  --content-type <type>  MIME type; guessed from the extension when omitted
  --timeout <minutes>    How long to wait for the transcode (default 60)

Environment (or a JSON file named by VIMEOPEN_CREDENTIALS_FILE, as written by setup:access):
  VIMEOPEN_ORIGIN          e.g. https://video.example.com
  CF_ACCESS_CLIENT_ID      Access service token client ID
  CF_ACCESS_CLIENT_SECRET  Access service token client secret`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    id: { type: "string" },
    title: { type: "string" },
    replace: { type: "boolean", default: false },
    publish: { type: "boolean", default: false },
    "no-wait": { type: "boolean", default: false },
    duration: { type: "string" },
    "content-type": { type: "string" },
    timeout: { type: "string", default: "60" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || positionals.length !== 1 || !values.id) {
  console.error(usage);
  process.exit(values.help ? 0 : 1);
}

const fileCredentials = process.env.VIMEOPEN_CREDENTIALS_FILE
  ? JSON.parse(await readFile(process.env.VIMEOPEN_CREDENTIALS_FILE, "utf8"))
  : {};
const setting = (name) => process.env[name] || fileCredentials[name];

function probeDuration(path) {
  const result = spawnSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path,
  ], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error("Could not read the duration with ffprobe; install FFmpeg or pass --duration <seconds>");
  }
  const seconds = Number(result.stdout.trim());
  if (!(seconds > 0)) throw new Error(`ffprobe reported an unusable duration: ${result.stdout.trim()}`);
  return seconds;
}

const [path] = positionals;
const { size } = await stat(path);
const durationSeconds = values.duration ? Number(values.duration) : probeDuration(path);
const timeoutMinutes = Number(values.timeout);
if (!(timeoutMinutes > 0)) throw new Error("--timeout must be a positive number of minutes");

const client = new VimeOpenClient({
  origin: setting("VIMEOPEN_ORIGIN") ?? "",
  clientId: setting("CF_ACCESS_CLIENT_ID"),
  clientSecret: setting("CF_ACCESS_CLIENT_SECRET"),
});

const file = await open(path, "r");
try {
  const result = await uploadVideo({
    client,
    videoId: values.id,
    filename: basename(path),
    size,
    durationSeconds,
    contentType: values["content-type"] ?? contentTypeFor(path),
    title: values.title ?? "",
    replace: values.replace,
    publish: values.publish,
    wait: !values["no-wait"],
    timeoutMs: timeoutMinutes * 60 * 1000,
    readChunk: async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new Error(`Short read at byte ${offset}: ${bytesRead} of ${length}`);
      return buffer;
    },
    log: (message) => console.error(message),
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await file.close();
}
