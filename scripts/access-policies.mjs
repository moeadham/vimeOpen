// Pure helpers for the Access application policies configure-access.mjs manages.
// vimeOpen accepts exactly two kinds of policy on its admin application:
//   - one Allow policy for current Cloudflare account members (people, via the browser), and
//   - Service Auth policies that each admit named service tokens (scripts and agents).
// Anything else is left for a person to review rather than silently kept or removed.

const SERVICE_TOKEN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;

export function assertServiceTokenName(name) {
  if (!SERVICE_TOKEN_NAME.test(name)) {
    throw new Error("VIMEOPEN_SERVICE_TOKEN_NAME must be 1-100 letters, digits, spaces, dots, underscores or hyphens");
  }
  return name;
}

function hasNoConditions(policy) {
  return !(policy.require?.length) && !(policy.exclude?.length);
}

export function isAccountMemberPolicy(policy, accountId) {
  return policy.decision === "allow"
    && policy.include?.length === 1
    && policy.include[0]?.cloudflare_account_member?.account_id === accountId
    && hasNoConditions(policy);
}

export function serviceTokenIds(policy) {
  if (policy.decision !== "non_identity" || !policy.include?.length || !hasNoConditions(policy)) return null;
  const ids = policy.include.map((rule) => rule?.service_token?.token_id);
  return ids.every((id) => typeof id === "string" && id.length > 0) ? ids : null;
}

export function classifyPolicies(policies, accountId) {
  const accountMember = [];
  const serviceToken = [];
  const other = [];
  for (const policy of policies) {
    if (isAccountMemberPolicy(policy, accountId)) accountMember.push(policy);
    else if (serviceTokenIds(policy)) serviceToken.push(policy);
    else other.push(policy);
  }
  return { accountMember, serviceToken, other };
}

export function policyAdmitsServiceToken(policies, tokenId) {
  return policies.some((policy) => serviceTokenIds(policy)?.includes(tokenId));
}

export function nextPrecedence(policies) {
  return policies.reduce((highest, policy) => Math.max(highest, Number(policy.precedence) || 0), 0) + 1;
}

export function serviceTokenPolicyBody(tokenId, tokenName, precedence) {
  return {
    name: `Service token: ${tokenName}`,
    decision: "non_identity",
    precedence,
    include: [{ service_token: { token_id: tokenId } }],
  };
}
