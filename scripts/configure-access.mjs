import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  assertServiceTokenName,
  classifyPolicies,
  nextPrecedence,
  policyAdmitsServiceToken,
  serviceTokenPolicyBody,
} from "./access-policies.mjs";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const hostname = process.env.VIMEOPEN_HOSTNAME;
if (!accountId || !token || !hostname) {
  console.error("Required: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VIMEOPEN_HOSTNAME");
  process.exit(1);
}
if (!/^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(hostname)) {
  throw new Error("VIMEOPEN_HOSTNAME must be a hostname without a scheme or path");
}

// Optional: a named Access service token so scripts and agents can call /admin/api/* without a browser.
const serviceTokenName = process.env.VIMEOPEN_SERVICE_TOKEN_NAME
  ? assertServiceTokenName(process.env.VIMEOPEN_SERVICE_TOKEN_NAME)
  : null;
const serviceTokenFile = resolve(process.env.VIMEOPEN_SERVICE_TOKEN_FILE || ".vimeopen-service-token.json");
const serviceTokenDuration = process.env.VIMEOPEN_SERVICE_TOKEN_DURATION || "8760h";

const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
async function cf(path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(`${init.method || "GET"} ${path}: ${JSON.stringify(body.errors || body)}`);
  return body.result;
}

const organization = await cf("/access/organizations");
const teamDomain = organization?.auth_domain;
if (!teamDomain) {
  throw new Error(
    "This account does not have a Zero Trust team domain. Complete Zero Trust onboarding in the dashboard, then rerun.",
  );
}

const idps = await cf("/access/identity_providers");
let idp = idps.find((item) => item.type === "cloudflare");
if (!idp) {
  idp = await cf("/access/identity_providers", {
    method: "POST",
    body: JSON.stringify({ name: "Cloudflare", type: "cloudflare", config: { restrict_to_account_members: true } }),
  });
  console.log("Created Cloudflare identity provider restricted to account members.");
} else if (!idp.config?.restrict_to_account_members) {
  if (idp.read_only) throw new Error("The existing Cloudflare identity provider is read-only and is not restricted to account members");
  idp = await cf(`/access/identity_providers/${idp.id}`, {
    method: "PUT",
    body: JSON.stringify({ name: idp.name || "Cloudflare", type: "cloudflare", config: { ...idp.config, restrict_to_account_members: true } }),
  });
  console.log("Restricted the existing Cloudflare identity provider to account members.");
}

const domain = `${hostname}/admin/*`;
const apps = await cf("/access/apps");
let app = apps.find((item) => item.domain === domain || item.destinations?.some((destination) => destination.uri === domain));
if (!app) {
  app = await cf("/access/apps", {
    method: "POST",
    body: JSON.stringify({
      name: "vimeOpen Admin",
      type: "self_hosted",
      domain,
      destinations: [{ type: "public", uri: domain }],
      session_duration: "24h",
      allowed_idps: [idp.id],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
    }),
  });
  console.log(`Created Access application for ${domain}.`);
} else {
  const allowedIdps = app.allowed_idps ?? [];
  if (allowedIdps.length !== 1 || allowedIdps[0] !== idp.id || !app.auto_redirect_to_identity) {
    throw new Error(
      `An Access application already exists for ${domain}, but it is not restricted to the Cloudflare identity provider. `
      + "Review or remove that application, then rerun.",
    );
  }
}

let policies = await cf(`/access/apps/${app.id}/policies`);
const { accountMember: accountMemberPolicies, other: unexpectedPolicies } = classifyPolicies(policies, accountId);
if (unexpectedPolicies.length) {
  throw new Error(
    `The existing Access application for ${domain} contains policies other than the account-member policy and `
    + "service-token policies. Review or remove those policies, then rerun.",
  );
}
if (accountMemberPolicies.length > 1) {
  throw new Error(`The Access application for ${domain} has duplicate account-member policies. Remove the duplicate, then rerun.`);
}
if (!accountMemberPolicies.length) {
  await cf(`/access/apps/${app.id}/policies`, {
    method: "POST",
    body: JSON.stringify({
      name: "Current Cloudflare account members",
      decision: "allow",
      precedence: nextPrecedence(policies),
      include: [{ cloudflare_account_member: { account_id: accountId } }],
    }),
  });
  console.log("Created Cloudflare Account Member allow policy.");
  policies = await cf(`/access/apps/${app.id}/policies`);
}

if (serviceTokenName) {
  const tokens = await cf("/access/service_tokens");
  const matching = tokens.filter((item) => item.name === serviceTokenName);
  if (matching.length > 1) {
    throw new Error(`More than one Access service token is named "${serviceTokenName}". Remove the duplicates, then rerun.`);
  }
  let serviceToken = matching[0];
  if (!serviceToken) {
    // Cloudflare returns the client secret only once, at creation: refuse before creating if it cannot be saved.
    if (existsSync(serviceTokenFile)) {
      throw new Error(`${serviceTokenFile} already exists. Move it away or set VIMEOPEN_SERVICE_TOKEN_FILE, then rerun.`);
    }
    serviceToken = await cf("/access/service_tokens", {
      method: "POST",
      body: JSON.stringify({ name: serviceTokenName, duration: serviceTokenDuration }),
    });
    writeFileSync(serviceTokenFile, `${JSON.stringify({
      VIMEOPEN_ORIGIN: `https://${hostname}`,
      CF_ACCESS_CLIENT_ID: serviceToken.client_id,
      CF_ACCESS_CLIENT_SECRET: serviceToken.client_secret,
    }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    console.log(`Created Access service token "${serviceTokenName}"; its credentials are in ${serviceTokenFile} (mode 600).`);
    console.log("The secret cannot be retrieved again. Store it in your secret manager, then delete the file.");
  } else {
    console.log(`Reusing Access service token "${serviceTokenName}" (expires ${serviceToken.expires_at ?? "never"}).`);
  }
  if (!policyAdmitsServiceToken(policies, serviceToken.id)) {
    await cf(`/access/apps/${app.id}/policies`, {
      method: "POST",
      body: JSON.stringify(serviceTokenPolicyBody(serviceToken.id, serviceTokenName, nextPrecedence(policies))),
    });
    console.log(`Created Service Auth policy admitting "${serviceTokenName}".`);
  }
}

const temporaryDirectory = mkdtempSync(join(tmpdir(), "vimeopen-access-"));
try {
  const secretsFile = join(temporaryDirectory, "access-secrets.json");
  writeFileSync(secretsFile, JSON.stringify({
    ACCESS_TEAM_DOMAIN: teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    ACCESS_AUD: app.aud,
  }), { mode: 0o600 });
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(npx, ["wrangler", "secret", "bulk", secretsFile], { stdio: "inherit" });
  if (result.status !== 0) throw new Error("Could not set Worker Access secrets");
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}
console.log(`Access is configured for https://${hostname}/admin/*.`);
