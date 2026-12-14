export interface AccessPolicy {
  id?: string;
  name?: string;
  decision?: string;
  precedence?: number;
  include?: Array<Record<string, any>>;
  require?: Array<Record<string, any>>;
  exclude?: Array<Record<string, any>>;
}

export function assertServiceTokenName(name: string): string;
export function isAccountMemberPolicy(policy: AccessPolicy, accountId: string): boolean;
export function serviceTokenIds(policy: AccessPolicy): string[] | null;
export function classifyPolicies(
  policies: AccessPolicy[],
  accountId: string,
): { accountMember: AccessPolicy[]; serviceToken: AccessPolicy[]; other: AccessPolicy[] };
export function policyAdmitsServiceToken(policies: AccessPolicy[], tokenId: string): boolean;
export function nextPrecedence(policies: AccessPolicy[]): number;
export function serviceTokenPolicyBody(
  tokenId: string,
  tokenName: string,
  precedence: number,
): { name: string; decision: "non_identity"; precedence: number; include: Array<{ service_token: { token_id: string } }> };
