import { describe, expect, test } from "vitest";
import { Schema } from "effect";
import { validateCliConfig } from "./validate.ts";

describe("validateCliConfig (plain)", () => {
  test("returns the decoded config with remotes decoded structurally", () => {
    const config = validateCliConfig({
      project_id: "plain-ref",
      remotes: { staging: { auth: { sms: { twilio: { enabled: true, account_sid: "" } } } } },
    });

    expect(config.project_id).toBe("plain-ref");
    expect(config.remotes.staging?.auth.sms.twilio.enabled).toBe(true);
  });

  test("throws a SchemaError for an invalid document", () => {
    let thrown: unknown;
    try {
      validateCliConfig({ project_id: 123 });
    } catch (error) {
      thrown = error;
    }

    expect(Schema.isSchemaError(thrown)).toBe(true);
  });
});
