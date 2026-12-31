import { describe, expect, it } from "vitest";

import { maskSecret } from "./mask-secret.ts";

describe("maskSecret", () => {
  it("returns the same fixed placeholder whatever the secret is", () => {
    expect(maskSecret("sb_secret_abcdef")).toBe("******");
    expect(maskSecret("a")).toBe("******");
    expect(maskSecret("")).toBe("******");
  });

  it("does not reveal the secret's length, prefix or characters", () => {
    expect(maskSecret("short")).toBe(maskSecret("a-much-much-longer-secret-value"));
    expect(maskSecret("sb_secret_abcdef")).not.toContain("sb_secret_");
  });

  it("is idempotent, so masking an already-masked value is harmless", () => {
    expect(maskSecret(maskSecret("secret"))).toBe("******");
  });
});
