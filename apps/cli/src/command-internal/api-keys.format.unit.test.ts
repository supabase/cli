import { describe, expect, it } from "vitest";

import { isPublicApiKey, maskSecretApiKeys } from "./api-keys.format.ts";

describe("isPublicApiKey", () => {
  it("treats publishable keys as public", () => {
    expect(isPublicApiKey({ name: "default", type: "publishable" })).toBe(true);
  });

  it("treats the legacy anon key as public, with or without a type", () => {
    expect(isPublicApiKey({ name: "anon", type: "legacy" })).toBe(true);
    expect(isPublicApiKey({ name: "anon" })).toBe(true);
    expect(isPublicApiKey({ name: "anon", type: null })).toBe(true);
  });

  it("treats secret keys and the legacy service_role key as secret", () => {
    expect(isPublicApiKey({ name: "default", type: "secret" })).toBe(false);
    expect(isPublicApiKey({ name: "service_role", type: "legacy" })).toBe(false);
    expect(isPublicApiKey({ name: "service_role" })).toBe(false);
  });

  it("treats an unknown key type as secret, even when it is named anon", () => {
    expect(isPublicApiKey({ name: "anon", type: "some-future-type" })).toBe(false);
    expect(isPublicApiKey({ name: "default", type: "some-future-type" })).toBe(false);
  });
});

describe("maskSecretApiKeys", () => {
  it("masks secret values and leaves public values as they are", () => {
    const masked = maskSecretApiKeys([
      { name: "anon", type: "legacy", api_key: "anon-value" },
      { name: "service_role", type: "legacy", api_key: "service-role-value" },
      { name: "default", type: "publishable", api_key: "sb_publishable_value" },
      { name: "default", type: "secret", api_key: "sb_secret_value" },
    ]);
    expect(masked.map((key) => key.api_key)).toEqual([
      "anon-value",
      "******",
      "sb_publishable_value",
      "******",
    ]);
  });

  it("leaves a null or missing secret value alone", () => {
    const masked = maskSecretApiKeys([
      { name: "service_role", type: "legacy", api_key: null },
      { name: "default", type: "secret" },
    ]);
    expect(masked[0]?.api_key).toBeNull();
    expect(masked[1]).not.toHaveProperty("api_key");
  });

  it("keeps every other field of a masked key", () => {
    const [masked] = maskSecretApiKeys([
      { name: "default", type: "secret", id: "key-id", api_key: "sb_secret_value" },
    ]);
    expect(masked).toEqual({
      name: "default",
      type: "secret",
      id: "key-id",
      api_key: "******",
    });
  });
});
