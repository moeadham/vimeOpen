import { describe, expect, it } from "vitest";
import { classifyPolicies, nextPrecedence, policyAdmitsServiceToken } from "../scripts/access-policies.mjs";

const ACCOUNT = "acct";
const member = { decision: "allow", precedence: 1, include: [{ cloudflare_account_member: { account_id: ACCOUNT } }] };
const token = { decision: "non_identity", precedence: 2, include: [{ service_token: { token_id: "tok-1" } }] };

describe("Access policy classification", () => {
  it("accepts the account-member policy alongside service-token policies", () => {
    const { accountMember, serviceToken, other } = classifyPolicies([member, token], ACCOUNT);
    expect(accountMember).toEqual([member]);
    expect(serviceToken).toEqual([token]);
    expect(other).toEqual([]);
  });

  it("flags anything that could admit other identities for review", () => {
    const policies = [
      { ...member, include: [{ cloudflare_account_member: { account_id: "someone-else" } }] },
      { ...member, include: [{ everyone: {} }] },
      { ...token, include: [{ service_token: { token_id: "tok-1" } }, { email: { email: "a@example.com" } }] },
      { ...token, include: [{ any_valid_service_token: {} }] },
      { ...token, require: [{ ip: { ip: "203.0.113.0/24" } }] },
      { ...token, decision: "bypass" },
    ];
    expect(classifyPolicies(policies, ACCOUNT).other).toHaveLength(policies.length);
  });

  it("detects whether a token is already admitted and picks a free precedence", () => {
    expect(policyAdmitsServiceToken([member, token], "tok-1")).toBe(true);
    expect(policyAdmitsServiceToken([member, token], "tok-2")).toBe(false);
    expect(nextPrecedence([member, token])).toBe(3);
    expect(nextPrecedence([])).toBe(1);
  });
});
