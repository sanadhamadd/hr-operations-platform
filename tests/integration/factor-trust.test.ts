import { describe, expect, it } from "vitest";

import { base32Decode, totpCode } from "./factor-trust";

/*
 * The fixtures' authenticator against RFC 6238's SHA-1 test vectors (Appendix B), truncated to
 * the six digits Supabase uses. The RFC's key is the ASCII text "12345678901234567890".
 */
describe("the fixtures' TOTP codes", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("decodes the base32 secret", () => {
    expect(base32Decode(secret).toString("ascii")).toBe("12345678901234567890");
    expect(base32Decode(secret.toLowerCase())).toEqual(base32Decode(secret));
    expect(() => base32Decode("not base32!")).toThrow("The secret is not base32.");
  });

  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("gives the RFC's code at %i seconds", (seconds, code) => {
    expect(totpCode(base32Decode(secret), Math.floor(seconds / 30))).toBe(code);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
