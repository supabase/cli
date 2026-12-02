import { describe, expect, it } from "vitest";

import {
  resolveThirdPartyIssuerUrl,
  thirdPartyIssuerUrlUnchecked,
  toPublicJwk,
  type ThirdPartyProvidersLike,
} from "./jwks.ts";

describe("toPublicJwk", () => {
  it("omits key_ops entirely for an RSA key whose ops filter down to none", () => {
    const result = toPublicJwk({ kty: "RSA", key_ops: ["sign"], n: "abc", e: "AQAB" });
    expect(result.key_ops).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("key_ops");
  });

  it("omits key_ops entirely for an EC key whose ops filter down to none", () => {
    const result = toPublicJwk({ kty: "EC", key_ops: ["sign"], crv: "P-256", x: "abc", y: "def" });
    expect(result.key_ops).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("key_ops");
  });

  it("keeps only the verify entry when key_ops mixes sign and verify", () => {
    const result = toPublicJwk({ kty: "RSA", key_ops: ["sign", "verify"], n: "abc", e: "AQAB" });
    expect(result.key_ops).toEqual(["verify"]);
  });

  it("leaves key_ops undefined when the input never set it", () => {
    const result = toPublicJwk({ kty: "RSA", n: "abc", e: "AQAB" });
    expect(result.key_ops).toBeUndefined();
  });
});

describe("auth.third_party.custom_oidc", () => {
  const thirdParty = (overrides: Partial<ThirdPartyProvidersLike>): ThirdPartyProvidersLike => ({
    firebase: { enabled: false },
    auth0: { enabled: false },
    aws_cognito: { enabled: false },
    clerk: { enabled: false },
    workos: { enabled: false },
    custom_oidc: { enabled: false },
    ...overrides,
  });
  const issuer_url = "http://localhost:8080/realms/demo";

  it("uses the configured issuer URL as is", () => {
    const enabled = thirdParty({ custom_oidc: { enabled: true, issuer_url } });
    expect(resolveThirdPartyIssuerUrl(enabled)).toBe(issuer_url);
    expect(thirdPartyIssuerUrlUnchecked(enabled)).toBe(issuer_url);
  });

  it("requires an issuer_url", () => {
    expect(() =>
      resolveThirdPartyIssuerUrl(thirdParty({ custom_oidc: { enabled: true } })),
    ).toThrow("Invalid config: auth.third_party.custom_oidc is enabled but without a issuer_url.");
  });

  it("counts toward the one enabled provider limit", () => {
    const both = thirdParty({
      workos: { enabled: true, issuer_url },
      custom_oidc: { enabled: true, issuer_url },
    });
    expect(() => resolveThirdPartyIssuerUrl(both)).toThrow(
      "Invalid config: Only one third_party provider allowed to be enabled at a time.",
    );
  });
});
