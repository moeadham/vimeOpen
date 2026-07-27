import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "./types";
import { HttpError } from "./http";

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function requireAccess(request: Request, env: Env): Promise<Record<string, unknown>> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new HttpError(401, "Cloudflare Access authentication required");

  const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!team || team.startsWith("REPLACE_")) {
    throw new HttpError(503, "Cloudflare Access is not configured");
  }
  const issuer = `https://${team}`;
  let jwks = jwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    jwksByIssuer.set(issuer, jwks);
  }
  const { payload } = await jwtVerify(token, jwks, {
    issuer,
    audience: env.ACCESS_AUD,
    algorithms: ["RS256"],
    clockTolerance: 5,
  });
  return payload as Record<string, unknown>;
}
