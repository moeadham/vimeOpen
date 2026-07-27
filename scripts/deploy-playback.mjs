import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: options.env ?? process.env,
      stdio: options.capture ? ["inherit", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    if (options.capture) {
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${args.join(" ")} failed:\n${stderr || stdout}`));
    });
  });
}

const fullConfig = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
const workerName = fullConfig.name;
if (!workerName) throw new Error("wrangler.jsonc must define the Worker name");

console.log("Building and testing the full and playback-only Workers...");
await run(npm, ["run", "check"]);
await run(npx, ["wrangler", "deploy", "--dry-run", "--config", "wrangler.playback.jsonc"]);

console.log("Resolving the D1 and R2 resources bound to the active deployment...");
const deploymentsResult = await run(npx, [
  "wrangler", "deployments", "list", "--name", workerName, "--json",
], { capture: true });
const deployments = JSON.parse(deploymentsResult.stdout);
const latestDeployment = deployments
  .toSorted((left, right) => Date.parse(left.created_on) - Date.parse(right.created_on))
  .at(-1);
const deployedVersions = latestDeployment?.versions ?? [];
if (deployedVersions.length !== 1 || Number(deployedVersions[0]?.percentage) !== 100) {
  throw new Error("Expected one active vimeopen version receiving 100% of traffic");
}
const versionResult = await run(npx, [
  "wrangler", "versions", "view", deployedVersions[0].version_id, "--name", workerName, "--json",
], { capture: true });
const version = JSON.parse(versionResult.stdout);
const bindings = version.resources?.bindings ?? [];
const database = bindings.find((binding) => binding.type === "d1" && binding.name === "DB");
const bucket = bindings.find((binding) => binding.type === "r2_bucket" && binding.name === "MEDIA");
if (!database?.database_id || !bucket?.bucket_name) {
  throw new Error("The active vimeopen deployment does not expose the expected DB and MEDIA bindings");
}

console.log("Checking for uploads, imports, or transcodes still in progress...");
const sql = `
  SELECT
    (SELECT COUNT(*) FROM versions WHERE status IN ('uploading','queued','transferring','processing')) AS active_versions,
    (SELECT COUNT(*) FROM imports WHERE status IN ('scanning','queued','running')) AS active_imports,
    (SELECT COUNT(*) FROM uploads WHERE status='uploading') AS active_uploads
`;
const query = await run(npx, [
  "wrangler", "d1", "execute", database.database_id, "--remote", "--json", "--command", sql,
], { capture: true });
const result = JSON.parse(query.stdout);
const row = result[0]?.results?.[0];
if (!row) throw new Error("Could not read the encoding job state from D1");

const activeVersions = Number(row.active_versions);
const activeImports = Number(row.active_imports);
const activeUploads = Number(row.active_uploads);
if (activeVersions || activeImports || activeUploads) {
  throw new Error(
    "Playback-only deployment refused because work is still active: "
    + `${activeVersions} version(s), ${activeImports} import(s), ${activeUploads} upload(s). `
    + "Wait for all work to finish, then rerun this command.",
  );
}

const sourceConfig = JSON.parse(await readFile("wrangler.playback.jsonc", "utf8"));
sourceConfig.d1_databases[0].database_id = database.database_id;
sourceConfig.r2_buckets[0].bucket_name = bucket.bucket_name;
const generatedConfig = join(process.cwd(), `.wrangler.playback.${process.pid}.jsonc`);
await writeFile(generatedConfig, `${JSON.stringify(sourceConfig, null, 2)}\n`, { mode: 0o600 });
try {
  console.log("Deploying playback-only Worker without Containers, Workflows, or Browser Rendering...");
  await run(npx, ["wrangler", "deploy", "--config", generatedConfig]);
} finally {
  await rm(generatedConfig, { force: true });
}

const expectedContainerNames = new Set(
  (fullConfig.containers ?? []).map((container) =>
    container.name ?? `${workerName}-${container.class_name}`.toLowerCase().replaceAll(" ", "-")),
);
if (expectedContainerNames.size) {
  console.log("Removing the encoding Container application so the account can use Workers Free...");
  const containersResult = await run(npx, [
    "wrangler", "containers", "list", "--json", "--per-page", "100",
  ], { capture: true });
  const containers = JSON.parse(containersResult.stdout);
  const matchedContainers = containers.filter((container) => expectedContainerNames.has(container.name));
  for (const container of matchedContainers) {
    await run(npx, ["wrangler", "containers", "delete", container.id], {
      env: { ...process.env, CI: "1" },
    });
  }
}

console.log(`
Playback-only mode is deployed. Existing /video/* and /media/* URLs are unchanged.
The admin, imports, uploads, and encoding are disabled. You may now switch the
account's Workers subscription to Free after verifying playback.
`);
