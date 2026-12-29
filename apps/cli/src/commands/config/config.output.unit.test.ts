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
  expect(() =>
    Schema.encodeSync(configOutput.validate)({
      ...payload,
      errors: [{ ...payload.errors[0], end_column: "2" }],
    }),
  ).toThrow(/errors.*0.*end_column/s);
});

it("requires both values and a known change class", () => {
  const accepts = (fields: Record<string, unknown>) =>
    Schema.is(configOutput.diff)({
      schema_version: 1,
      message: "ok",
      config_schema: "v1",
      target: { project_ref: "ref", local_scope: "base" },
      scope: { present: [], missing: [] },
      masked: [],
      unmanaged: [],
      changes: [{ path: ["api"], class: "update", declared: true, ...fields }],
      counts: { update: 1, remote_only: 0, local_only: 0, total: 1 },
    });
  const values = { local: null, remote: { enabled: true } };
  expect(accepts(values)).toBe(true);
  expect(accepts({ local: null })).toBe(false);
  expect(accepts({ remote: null })).toBe(false);
  expect(accepts({ ...values, class: "unknown" })).toBe(false);
  expect(accepts({ ...values, env_variables: [7] })).toBe(false);
  expect(accepts({ ...values, origin: { source: "shell" } })).toBe(false);
});

it("checks push service names and statuses", () => {
  const accepts = (service: string, status: string) =>
    Schema.is(configOutput.push)({
      schema_version: 1,
      message: "ok",
      project_ref: "ref",
      target: { project_ref: "ref" },
      services: [{ service, status, changes: [] }],
      unsupported: [],
      unencodable: [],
      forced: [],
      unmanaged: [],
      secrets: { sent: [], unchanged: [], not_set: [], gated: [], unencodable: [], skipped: [] },
      remote_only: 0,
      scope: { present: [], missing: [] },
    });
  expect(accepts("api", "updated")).toBe(true);
  expect(accepts("experimental.webhooks", "up_to_date")).toBe(true);
  expect(accepts("api", "unknown")).toBe(false);
  expect(accepts("unknown", "updated")).toBe(false);
});

it("checks pull skip reasons and document paths", () => {
  const accepts = (fields: Record<string, unknown>) =>
    Schema.is(configOutput.pull)({
      schema_version: 1,
      message: "ok",
      config_schema: "v1",
      config_path: "supabase/config.toml",
      format: "toml",
      target: { project_ref: "ref", local_scope: "base" },
      scope: { present: [], missing: [] },
      masked: [],
      unmanaged: [],
      warnings: [],
      destination: { scope: "base", created: false },
      dry_run: true,
      wrote: false,
      changes: [
        {
          path: ["api"],
          class: "update",
          declared: true,
          local: null,
          remote: true,
          written: false,
          ...fields,
        },
      ],
      counts: { update: 1, remote_only: 0, local_only: 0, total: 1, written: 0, skipped: 1 },
    });
  expect(accepts({ skipped_reason: "dry_run" })).toBe(true);
  expect(accepts({ skipped_reason: "unknown" })).toBe(false);
  expect(accepts({ skipped_reason: 7 })).toBe(false);
  expect(accepts({ written: true, document_path: ["api"] })).toBe(true);
  expect(accepts({ written: true, document_path: [42] })).toBe(false);
});

it("rejects an incomplete dry run instead of treating it as an already converted file", () => {
  const payload = { message: "ok", path: "supabase/config.jsonc", converted: false };
  expect(Schema.is(configOutput.convert)(payload)).toBe(true);
  expect(Schema.is(configOutput.convert)({ ...payload, dry_run: true })).toBe(false);
});
