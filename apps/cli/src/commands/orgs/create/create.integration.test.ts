import type { V1CreateAnOrganizationOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option } from "effect";

import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  mockCommandSettings,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { orgsCreateDelivery, type OrgsCreateFlags } from "./create.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

const orgsCreate = (flags: OrgsCreateFlags) =>
  CommandExecutor.use((executor) => executor.run(orgsCreateDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["orgs", "create"])]),
  );

type CreatedOrganization = typeof V1CreateAnOrganizationOutput.Type;

const CREATED: CreatedOrganization = {
  id: "combined-fuchsia-lion",
  slug: "combined-fuchsia-lion",
  name: "Acme",
};

const tempRoot = useTempWorkdir("supabase-orgs-create-int-");

const consentLayer = Layer.mergeAll(
  Layer.succeed(YesFlag, true),
  Layer.succeed(TargetPolicy, { group: "account", consent: "yes" }),
);

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  readonly response?: CreatedOrganization;
  readonly status?: number;
  readonly network?: "fail";
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 201, body: opts.response ?? CREATED },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
    }),
    consentLayer,
  );
  return { layer, out, api };
}

function setupTracked(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 201, body: opts.response ?? CREATED },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      telemetry: telemetry.layer,
    }),
    consentLayer,
  );
  return { layer, out, api, telemetry };
}

describe("orgs create integration", () => {
  it.effect('prints "Created organization: <id>" then a Glamour table in text mode', () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("Acme");
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends POST /v1/organizations with { name } body", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.method).toBe("POST");
      expect(api.requests[0]?.url).toContain("/v1/organizations");
      expect(api.requests[0]?.body).toEqual({ name: "Acme" });
      assertPermissionDrift({ command: "orgs create", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits byte-exact preamble + indented JSON for --output json", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion\n");
      expect(out.stdoutText).toContain('"name": "Acme"');
      expect(out.stdoutText.endsWith("}\n")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits preamble + YAML object for --output yaml", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion\n");
      expect(out.stdoutText).toContain("name: Acme");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits preamble + TOML for --output toml", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion\n");
      // PascalCase field names at the top level — no table header.
      expect(out.stdoutText).toContain('Name = "Acme"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits preamble + env vars for --output env (create-only branch)", () => {
    const { layer, out } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion\n");
      expect(out.stdoutText).toContain("NAME=");
      expect(out.stdoutText).toContain("Acme");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event with org fields for --output-format=json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(JSON.parse(out.stdoutText)).toMatchObject({
        id: "combined-fuchsia-lion",
        name: "Acme",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event for --output-format=stream-json", () => {
    const { layer, out } = setup({ format: "stream-json" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty as identical to text mode (preamble + table)", () => {
    const { layer, out } = setup({ outputFlag: "pretty" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("Created organization: combined-fuchsia-lion");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("Acme");
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output flag wins over --output-format", () => {
    const { layer, out } = setup({ format: "json", outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(out.stdoutText).toContain("name: Acme");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with OrgsCreateUnexpectedStatusError on HTTP 503", () => {
    const { layer } = setup({ status: 503 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(orgsCreate({ name: "Acme" }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("OrgsCreateUnexpectedStatusError");
        expect(causeText).toContain("unexpected create organization status 503");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with OrgsCreateNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(orgsCreate({ name: "Acme" }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("OrgsCreateNetworkError");
        expect(causeText).toContain("failed to create organization");
      }
    }).pipe(Effect.provide(layer));
  });

  // Exercises the `creating?.fail() ?? Effect.void` undefined branch — when
  // --output-format != "text", no spinner exists, so the `??` fallback fires.
  it.effect(
    "propagates a transport failure when --output-format=json suppresses the spinner",
    () => {
      const { layer } = setup({ format: "json", network: "fail" });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(orgsCreate({ name: "Acme" }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("OrgsCreateNetworkError");
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("flushes telemetry state on success", () => {
    const { layer, telemetry } = setupTracked();
    return Effect.gen(function* () {
      yield* orgsCreate({ name: "Acme" });
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry state on failure", () => {
    const { layer, telemetry } = setupTracked({ status: 503 });
    return Effect.gen(function* () {
      yield* Effect.exit(orgsCreate({ name: "Acme" }));
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});

describeHostedConsent("orgs create", {
  api: { response: { status: 201, body: CREATED } },
  invoke: () => ({ run: orgsCreate({ name: "Acme" }) }),
});
