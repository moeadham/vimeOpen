import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log(`Usage: npm run setup

Environment:
  CLOUDFLARE_API_TOKEN     Optional Access configuration token
  CLOUDFLARE_ACCOUNT_ID    Required only when Wrangler has multiple accounts
  VIMEOPEN_PUBLIC_ORIGIN   Optional HTTPS custom domain/origin override
  VIMEOPEN_SKIP_ACCESS=1   Deploy without configuring Cloudflare Access
  VIMEOPEN_SERVICE_TOKEN_NAME  Optional Access service token for scripted uploads (npm run upload)
  VIMEOPEN_SERVICE_TOKEN_FILE  Where a newly created token's credentials are written
                               (default .vimeopen-service-token.json)`);
  process.exit(0);
}

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: process.cwd(),
      env: options.env ?? process.env,
      stdio: options.capture ? ["inherit", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    if (options.capture) {
      child.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        stdout += text;
        if (options.echo !== false) process.stdout.write(text);
      });
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        stderr += text;
        if (options.echo !== false) process.stderr.write(text);
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${commandArgs.join(" ")} exited with status ${code}`));
    });
  });
}

function normalizeOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("VIMEOPEN_PUBLIC_ORIGIN must be an HTTPS origin without a path, query, or fragment");
  }
  return url.origin;
}

console.log("Checking Wrangler authentication...");
const whoami = await run(npx, ["wrangler", "whoami", "--json"], { capture: true, echo: false });
const identity = JSON.parse(whoami.stdout);
if (!identity.loggedIn) throw new Error("Wrangler is not authenticated. Run: npx wrangler login");

const requestedAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const accounts = identity.accounts ?? [];
const account = requestedAccountId
  ? accounts.find((candidate) => candidate.id === requestedAccountId)
  : accounts.length === 1 ? accounts[0] : undefined;
if (!account) {
  throw new Error(
    requestedAccountId
      ? "CLOUDFLARE_ACCOUNT_ID is not available to the current Wrangler login"
      : "Wrangler has access to multiple accounts. Set CLOUDFLARE_ACCOUNT_ID and rerun setup.",
  );
}

console.log("Building and testing...");
await run(npm, ["run", "check"]);

console.log("Deploying Worker and automatically provisioning D1 and R2...");
const deployment = await run(npx, ["wrangler", "deploy"], { capture: true });
const explicitOrigin = process.env.VIMEOPEN_PUBLIC_ORIGIN;
const workersDevMatch = deployment.stdout.match(/https:\/\/[A-Za-z0-9.-]+\.workers\.dev\b/);
const publicOrigin = explicitOrigin
  ? normalizeOrigin(explicitOrigin)
  : workersDevMatch ? normalizeOrigin(workersDevMatch[0]) : null;
if (!publicOrigin) {
  throw new Error(
    "The deployment succeeded, but its public origin could not be detected. "
    + "Set VIMEOPEN_PUBLIC_ORIGIN=https://your-hostname and rerun setup.",
  );
}

console.log("Installing Worker secrets...");
const listedSecrets = await run(npx, ["wrangler", "secret", "list", "--format", "json"], {
  capture: true,
  echo: false,
});
const existingSecretNames = new Set(JSON.parse(listedSecrets.stdout).map((secret) => secret.name));
const temporaryDirectory = await mkdtemp(join(tmpdir(), "vimeopen-setup-"));
try {
  const secretsFile = join(temporaryDirectory, "worker-secrets.json");
  const secrets = { PUBLIC_ORIGIN: publicOrigin };
  if (!existingSecretNames.has("VIMEO_TOKEN_ENCRYPTION_KEY")) {
    secrets.VIMEO_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  }
  await writeFile(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
  await run(npx, ["wrangler", "secret", "bulk", secretsFile]);
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

console.log("Applying D1 migrations...");
await run(npx, ["wrangler", "d1", "migrations", "apply", "DB", "--remote"]);

const skipAccess = process.env.VIMEOPEN_SKIP_ACCESS === "1";
if (!skipAccess && process.env.CLOUDFLARE_API_TOKEN) {
  console.log("Configuring Cloudflare Access for /admin/*...");
  await run(process.execPath, ["scripts/configure-access.mjs"], {
    env: {
      ...process.env,
      CLOUDFLARE_ACCOUNT_ID: account.id,
      VIMEOPEN_HOSTNAME: new URL(publicOrigin).hostname,
    },
  });
} else if (!skipAccess) {
  console.warn(`
Cloudflare resources are deployed, but /admin/* is intentionally locked until Access is configured.
Create the narrowly scoped API token described in README.md, export it securely, then run:

  CLOUDFLARE_ACCOUNT_ID=${account.id} \\
  VIMEOPEN_HOSTNAME=${new URL(publicOrigin).hostname} \\
  npm run setup:access
`);
}

const health = await fetch(`${publicOrigin}/health`);
if (!health.ok) throw new Error(`Health check failed with HTTP ${health.status}`);

console.log(`
vimeOpen is deployed.

Player base: ${publicOrigin}/video/<vimeo-id>
Admin:       ${publicOrigin}/admin/
Health:      ${publicOrigin}/health
`);
