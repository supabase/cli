import type { V1ListAllOrganizationsOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  mockCommandSettings,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { orgsListDelivery } from "./list.command.ts";

const runList = CommandExecutor.use((executor) =>
  executor.run({ owner: "executor", ...orgsListDelivery }, {}, Layer.empty),
).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["orgs", "list"])]));

const orgsList = (_flags: Record<string, never>) => runList;

type Organizations = typeof V1ListAllOrganizationsOutput.Type;

const SAMPLE_ORG: Organizations[number] = {
  id: "combined-fuchsia-lion",
  slug: "combined-fuchsia-lion",
  name: "Test Org",
};

const SAMPLE_ORG_PIPE: Organizations[number] = {
  id: "calm-cobalt-emu",
  slug: "calm-cobalt-emu",
  name: "with|pipe",
};

const tempRoot = useTempWorkdir("supabase-orgs-list-int-");

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  readonly response?: Organizations;
  readonly status?: number;
  readonly network?: "fail";
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_ORG] },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });
  return { layer, out, api };
}

function setupTracked(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_ORG] },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    telemetry: telemetry.layer,
  });
  return { layer, out, api, telemetry };
}

describe("orgs list integration", () => {
  it.effect("renders a Glamour table with ID and NAME columns in text mode", () => {
    const { layer, out } = setup({ response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("ID");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("combined-fuchsia-lion");
      expect(out.stdoutText).toContain("Test Org");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders an empty table when the API returns []", () => {
    const { layer, out } = setup({ response: [] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).not.toContain("Test Org");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders literal | characters in organization names", () => {
    const { layer, out } = setup({ response: [SAMPLE_ORG_PIPE] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("with|pipe");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event with { organizations } for --output-format=json", () => {
    const { layer, out } = setup({ format: "json", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      const result: unknown = JSON.parse(out.stdoutText);
      expect(result).toBeDefined();
      expect(result).toMatchObject({ organizations: [SAMPLE_ORG] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event for --output-format=stream-json", () => {
    const { layer, out } = setup({ format: "stream-json", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits byte-exact indented JSON for --output json", () => {
    const { layer, out } = setup({ outputFlag: "json", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText.startsWith("[\n  {\n")).toBe(true);
      expect(out.stdoutText.endsWith("]\n")).toBe(true);
      expect(out.stdoutText).toContain('"name": "Test Org"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a YAML array for --output yaml", () => {
    const { layer, out } = setup({ outputFlag: "yaml", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("name: Test Org");
    }).pipe(Effect.provide(layer));
  });

  it.effect("wraps result as { organizations = [...] } for --output toml", () => {
    const { layer, out } = setup({ outputFlag: "toml", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("[[organizations]]");
      // PascalCase field names with a 2-space indent.
      expect(out.stdoutText).toContain('  Name = "Test Org"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with OrgsEnvNotSupportedError for --output env", () => {
    const { layer } = setup({ outputFlag: "env", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(orgsList({}));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("OrgsEnvNotSupportedError");
        expect(causeText).toContain("--output env flag is not supported");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty as identical to text mode (table render)", () => {
    const { layer, out } = setup({ outputFlag: "pretty", response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("Test Org");
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output flag wins over --output-format", () => {
    const { layer, out } = setup({
      format: "json",
      outputFlag: "yaml",
      response: [SAMPLE_ORG],
    });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(out.stdoutText).toContain("name: Test Org");
    }).pipe(Effect.provide(layer));
  });

  it.effect("calls GET /v1/organizations with no path params", () => {
    const { layer, api } = setup({ response: [SAMPLE_ORG] });
    return Effect.gen(function* () {
      yield* orgsList({});
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.method).toBe("GET");
      expect(api.requests[0]?.url).toContain("/v1/organizations");
      assertPermissionDrift({ command: "orgs list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with OrgsListUnexpectedStatusError on HTTP 503", () => {
    const { layer } = setup({ status: 503, response: [] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(orgsList({}));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("OrgsListUnexpectedStatusError");
        expect(causeText).toContain("unexpected list organizations status 503");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with OrgsListNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(orgsList({}));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("OrgsListNetworkError");
        expect(causeText).toContain("failed to list organizations");
      }
    }).pipe(Effect.provide(layer));
  });

  // Exercises the `fetching?.fail() ?? Effect.void` undefined branch — when
  // --output-format != "text", no spinner exists, so the `??` fallback fires.
  it.effect(
    "propagates a transport failure when --output-format=json suppresses the spinner",
    () => {
      const { layer } = setup({ format: "json", network: "fail" });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(orgsList({}));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("OrgsListNetworkError");
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("flushes telemetry state on success", () => {
    const { layer, telemetry } = setupTracked();
    return Effect.gen(function* () {
      yield* runList;
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry state on failure", () => {
    const { layer, telemetry } = setupTracked({ status: 503 });
    return Effect.gen(function* () {
      yield* Effect.exit(runList);
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});
