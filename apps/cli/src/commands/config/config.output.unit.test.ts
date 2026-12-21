import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { configOutput } from "./config.output.ts";

it.each(Object.entries(configOutput))(
  "%s rejects a message without the command payload",
  (_, schema) => {
    expect(Schema.is(schema)({ message: "ok" })).toBe(false);
  },
);

it("checks nested validation problems and preserves the original key order", () => {
  const payload = {
    schema_version: 1,
    valid: false,
    complete: false,
    stopped_at: "syntax",
    file: "supabase/config.toml",
    format: "toml",
    remotes: [],
    unknown_values: 0,
    deferred: [],
    errors: [{ code: "syntax", severity: "error", reason: "Invalid TOML", line: 1 }],
    warnings: [],
    message: "1 problem",
  };
  expect(JSON.stringify(Schema.encodeSync(configOutput.validate)(payload))).toBe(
    JSON.stringify(payload),
  );
  const accepts = Schema.is(configOutput.validate);
  expect(accepts({ ...payload, valid: "no" })).toBe(false);
  expect(accepts({ ...payload, errors: 7 })).toBe(false);
  expect(accepts({ ...payload, errors: [{ ...payload.errors[0], line: "1" }] })).toBe(false);
});

it("rejects an incomplete dry run instead of treating it as an already converted file", () => {
  const payload = { message: "ok", path: "supabase/config.jsonc", converted: false };
  expect(Schema.is(configOutput.convert)(payload)).toBe(true);
  expect(Schema.is(configOutput.convert)({ ...payload, dry_run: true })).toBe(false);
});
