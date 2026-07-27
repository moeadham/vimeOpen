import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../src/crypto";

describe("Vimeo token encryption", () => {
  it("round trips AES-256-GCM without storing plaintext", async () => {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const secret = "vimeo-access-token-that-must-not-leak";
    const encrypted = await encryptSecret(secret, key);
    expect(encrypted.ciphertext).not.toContain(secret);
    expect(await decryptSecret(encrypted.ciphertext, encrypted.iv, key)).toBe(secret);
  });

  it("rejects the wrong key", async () => {
    const first = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const second = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const encrypted = await encryptSecret("token", first);
    await expect(decryptSecret(encrypted.ciphertext, encrypted.iv, second)).rejects.toThrow();
  });
});
