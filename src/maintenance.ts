import type { Env } from "./types";

export async function expireImportCredentials(env: Pick<Env, "DB">): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(`
    UPDATE imports SET encrypted_token=NULL,token_iv=NULL,status=CASE WHEN status IN ('complete','cancelled') THEN status ELSE 'failed' END,
      error=CASE WHEN status IN ('complete','cancelled') THEN error ELSE 'Credential retention expired' END,updated_at=?
    WHERE expires_at <= ? AND encrypted_token IS NOT NULL
  `).bind(now, now).run();
}
