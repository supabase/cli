import { describe, expect, it } from "@effect/vitest";
import { activateDelivery, checkDelivery, getDelivery } from "./vanity-subdomains.delivery.ts";

describe("legacy vanity resource output", () => {
  const extra = { future_field: "fixture", message: "" } as const;
  for (const outputFlag of ["json", "env"] as const) {
    it(`preserves new API fields but excludes the managed message in ${outputFlag}`, () => {
      const context = { format: "text", outputFlag } as const;
      const results = [
        getDelivery.hooks.onV3ResultEncode({ output: { status: "active", ...extra } }, context),
        checkDelivery.hooks.onV3ResultEncode(
          { output: { available: false, ...extra }, hookData: { desiredSubdomain: "example" } },
          context,
        ),
        activateDelivery.hooks.onV3ResultEncode(
          { output: { custom_domain: "example.com", ...extra } },
          context,
        ),
      ];
      for (const result of results) {
        expect(result).toContain("fixture");
        expect(result).not.toMatch(/message/i);
      }
    });
  }
});
