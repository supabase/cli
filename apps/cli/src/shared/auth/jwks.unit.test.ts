import { describe, expect, it } from "vitest";

import {
  isIssuerUrl,
  resolveThirdPartyIssuers,
  thirdPartyIssuersUnchecked,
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

describe("third-party issuers", () => {
  const thirdParty = (overrides: Partial<ThirdPartyProvidersLike>): ThirdPartyProvidersLike => ({
    firebase: { enabled: false },
    auth0: { enabled: false },
    aws_cognito: { enabled: false },
    clerk: { enabled: false },
    workos: { enabled: false },
    ...overrides,
  });
  const keycloak = "http://localhost:8080/realms/demo";

  it("lists the named provider first, then enabled custom issuers by name", () => {
    const config = thirdParty({
      workos: { enabled: true, issuer_url: "https://workos.example" },
      custom: {
        zitadel: { enabled: true, issuer_url: "https://zitadel.example" },
        authentik: { enabled: false, issuer_url: "https://authentik.example" },
        keycloak: { enabled: true, issuer_url: keycloak },
      },
    });
    const expected = [
      { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
      { configPath: "auth.third_party.custom.keycloak", issuerUrl: keycloak },
      { configPath: "auth.third_party.custom.zitadel", issuerUrl: "https://zitadel.example" },
    ];
    expect(resolveThirdPartyIssuers(config)).toEqual(expected);
    expect(thirdPartyIssuersUnchecked(config)).toEqual(expected);
  });

  it("still allows only one named provider", () => {
    const both = thirdParty({
      workos: { enabled: true, issuer_url: "https://workos.example" },
      clerk: { enabled: true, domain: "clerk.example.com" },
    });
    expect(() => resolveThirdPartyIssuers(both)).toThrow(
      "Invalid config: Only one third_party provider allowed to be enabled at a time.",
    );
  });

  it("requires an enabled custom issuer to have a usable issuer_url", () => {
    expect(() =>
      resolveThirdPartyIssuers(thirdParty({ custom: { keycloak: { enabled: true } } })),
    ).toThrow(
      "Invalid config: auth.third_party.custom.keycloak is enabled but without an issuer_url.",
    );
    expect(() =>
      resolveThirdPartyIssuers(
        thirdParty({ custom: { keycloak: { enabled: true, issuer_url: "keycloak.local/demo" } } }),
      ),
    ).toThrow(
      "Invalid config: auth.third_party.custom.keycloak.issuer_url must be an absolute http or https URL without credentials, a query or a fragment.",
    );
  });

  it("skips unusable custom issuers without throwing when unchecked", () => {
    const config = thirdParty({
      custom: {
        missing: { enabled: true },
        relative: { enabled: true, issuer_url: "keycloak.local/demo" },
        keycloak: { enabled: true, issuer_url: keycloak },
      },
    });
    expect(thirdPartyIssuersUnchecked(config)).toEqual([
      { configPath: "auth.third_party.custom.keycloak", issuerUrl: keycloak },
    ]);
  });
});

describe("isIssuerUrl", () => {
  it.each([
    "https://idp.example.com",
    "http://localhost:8080/realms/demo",
    "http://127.0.0.1:9000/",
    "https://idp.example.com/tenant//",
  ])("accepts %s", (value) => {
    expect(isIssuerUrl(value)).toBe(true);
  });

  it.each([
    "",
    "keycloak.local/realms/demo",
    "/realms/demo",
    "file:///etc/passwd",
    "ftp://idp.example.com",
    "https://idp.example.com?",
    "https://idp.example.com/?tenant=a",
    "https://idp.example.com#",
    "https://idp.example.com/#keys",
    " https://idp.example.com",
    "https://idp.example.com/realms/de mo",
    "https://a\u0000",
    "https://a\u0001",
    "https://user:pass@idp.example.com/realms/demo",
    "https://user@idp.example.com/realms/demo",
    "https://idp.example.com/realms/demo\\",
  ])("rejects %j", (value) => {
    expect(isIssuerUrl(value)).toBe(false);
  });
});
