import { type V1GetHostnameConfigOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";

import { mockAnalytics, mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  unverifiedTargetBanner,
} from "../../../../tests/helpers/command-mocks.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { domainsGetDelivery, type DomainsGetFlags } from "./get.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

const domainsGet = (flags: DomainsGetFlags) =>
  CommandExecutor.use((executor) => executor.run(domainsGetDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["domains", "get"])]),
  );

const HOSTNAME_RESPONSE: typeof V1GetHostnameConfigOutput.Type = {
  status: "1_not_started",
  custom_hostname: "shop.acme.dev",
  data: {
    success: true,
    errors: [],
    messages: [],
    result: {
      id: "id-1",
      hostname: "shop.acme.dev",
      ssl: { status: "active", validation_records: [] },
      ownership_verification: { type: "txt", name: "n", value: "v" },
      custom_origin_server: "abc.supabase.co",
      status: "active",
    },
  },
};

type OutputFlagValue = "env" | "pretty" | "json" | "toml" | "yaml";

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: OutputFlagValue;
  readonly status?: number;
  readonly network?: "fail";
  readonly response?: unknown;
}

/** Just enough of the JSON envelope to reach the fields under assertion. */
const JsonResult = Schema.Struct({
  data: Schema.Struct({
    result: Schema.Struct({
      ownership_verification: Schema.Unknown,
      custom_origin_server: Schema.String,
      ssl: Schema.Struct({ status: Schema.String, validation_records: Schema.Unknown }),
    }),
  }),
});

const JsonEnvelope = Schema.Record(Schema.String, Schema.Unknown);

const tempRoot = useTempWorkdir("supabase-domains-get-int-");

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = mockAnalytics();
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? HOSTNAME_RESPONSE },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    analytics,
    telemetry: telemetry.layer,
    linkedProjectCache: linkedProjectCache.layer,
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });
  return { layer, out, api, analytics, telemetry, linkedProjectCache };
}

const baseFlags = {
  remote: Option.none(),
  projectRef: Option.none<string>(),
  includeRawOutput: Option.none<boolean>(),
};

describe("domains get integration", () => {
  it.effect("prints the hostname status to stderr in text mode", () => {
    const { layer, out, api, telemetry, linkedProjectCache } = setup();
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toContain("Custom hostname configuration not started.");
      expect(out.stdoutText).toBe("");
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/custom-hostname`,
      ]);
      assertPermissionDrift({ command: "domains get", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured success object for --output-format json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      const result = yield* decodeJson(out.stdoutText);
      expect(result).toMatchObject({ custom_hostname: "shop.acme.dev" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured success object for --output-format stream-json", () => {
    const { layer, out } = setup({ format: "stream-json" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits indented JSON to stdout with no status on stderr for -o json", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stdoutText.startsWith("{")).toBe(true);
      expect(out.stdoutText).toContain('"custom_hostname": "shop.acme.dev"');
      // Structured -o output: human status is suppressed entirely — see emit.
      expect(out.stderrText).toBe(unverifiedTargetBanner());
    }).pipe(Effect.provide(layer));
  });

  it.effect("backfills zero values in JSON output when the API omits nested fields", () => {
    const {
      ownership_verification: _ownershipVerification,
      custom_origin_server: _customOriginServer,
      ...resultWithoutOwnershipVerification
    } = HOSTNAME_RESPONSE.data.result;
    const response: typeof V1GetHostnameConfigOutput.Type = {
      ...HOSTNAME_RESPONSE,
      data: {
        ...HOSTNAME_RESPONSE.data,
        result: {
          ...resultWithoutOwnershipVerification,
          ssl: { validation_records: [{ txt_name: "_acme" }] },
        },
      },
    };
    const { layer, out } = setup({ outputFlag: "json", response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(JsonResult))(out.stdoutText);
      expect(parsed.data.result.ownership_verification).toEqual({ type: "", name: "", value: "" });
      expect(parsed.data.result.custom_origin_server).toBe("");
      expect(parsed.data.result.ssl.status).toBe("");
      expect(parsed.data.result.ssl.validation_records).toEqual([
        { txt_name: "_acme", txt_value: "" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("appends missing hostname fields after data in machine JSON", () => {
    const { layer, out } = setup({ format: "json", response: { data: HOSTNAME_RESPONSE.data } });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stdoutText).toBe(
        `${JSON.stringify({ data: HOSTNAME_RESPONSE.data, status: "", custom_hostname: "", message: "" })}\n`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("handles a pending hostname response without SSL details", () => {
    const { ssl: _ssl, ...resultWithoutSsl } = HOSTNAME_RESPONSE.data.result;
    const response: typeof V1GetHostnameConfigOutput.Type = {
      ...HOSTNAME_RESPONSE,
      status: "2_initiated",
      data: {
        ...HOSTNAME_RESPONSE.data,
        result: { ...resultWithoutSsl, status: "pending" },
      },
    };
    const { layer, out } = setup({ response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toBe(
        unverifiedTargetBanner() +
          "Custom hostname setup is being initialized; please request re-verification in a few seconds.\n",
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("backfills zero values in JSON output when the API omits envelope fields", () => {
    const {
      status: _status,
      custom_hostname: _customHostname,
      ...responseWithoutEnvelope
    } = HOSTNAME_RESPONSE;
    const {
      ownership_verification: _ownershipVerification,
      ...resultWithoutOwnershipVerification
    } = HOSTNAME_RESPONSE.data.result;
    const response: typeof V1GetHostnameConfigOutput.Type = {
      ...responseWithoutEnvelope,
      data: {
        ...HOSTNAME_RESPONSE.data,
        result: {
          ...resultWithoutOwnershipVerification,
          ssl: { status: "initializing" },
          status: "pending",
        },
      },
    };
    const { layer, out } = setup({ outputFlag: "json", response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(JsonEnvelope))(
        out.stdoutText,
      );
      expect(parsed.status).toBe("");
      expect(parsed.custom_hostname).toBe("");
      expect(parsed.data).toMatchObject({
        result: {
          ownership_verification: { type: "", name: "", value: "" },
          ssl: { status: "initializing", validation_records: [] },
          status: "pending",
        },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints processing guidance in text mode when the API omits envelope fields", () => {
    const {
      status: _status,
      custom_hostname: _customHostname,
      ...responseWithoutEnvelope
    } = HOSTNAME_RESPONSE;
    const response: typeof V1GetHostnameConfigOutput.Type = {
      ...responseWithoutEnvelope,
      data: {
        ...HOSTNAME_RESPONSE.data,
        result: {
          ...HOSTNAME_RESPONSE.data.result,
          ssl: { status: "initializing" },
          status: "pending",
        },
      },
    };
    const { layer, out } = setup({ response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toBe(
        unverifiedTargetBanner() +
          "Custom hostname setup is being initialized; please request re-verification in a few seconds.\n",
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints outstanding ACME validation records in text mode", () => {
    const response: typeof V1GetHostnameConfigOutput.Type = {
      status: "2_initiated",
      custom_hostname: "sbstg4.thewheatfield.org",
      data: {
        success: true,
        errors: [],
        messages: [],
        result: {
          id: "bd8d3485-bcfb-41cd-a094-ccec2af6be48",
          hostname: "sbstg4.thewheatfield.org",
          ownership_verification: { name: "", type: "", value: "" },
          custom_origin_server: "coekrxjvyzzhmchfbwzr.supabase.red",
          status: "active",
          ssl: {
            status: "pending_validation",
            validation_records: [
              {
                txt_name: "_acme-challenge.sbstg4.thewheatfield.org",
                txt_value: "i6XyXv3kU4SRX9YcCE8h4LExoHE6y_poV1-5R1cjpk4",
              },
            ],
          },
        },
      },
    };
    const { layer, out } = setup({ response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toBe(
        unverifiedTargetBanner() +
          "Custom hostname verification in-progress; please configure the appropriate DNS entries and request re-verification.\n" +
          "Required outstanding validation records:\n" +
          "\t_acme-challenge.sbstg4.thewheatfield.org TXT -> i6XyXv3kU4SRX9YcCE8h4LExoHE6y_poV1-5R1cjpk4\n",
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not print partial ACME validation records", () => {
    const response: typeof V1GetHostnameConfigOutput.Type = {
      ...HOSTNAME_RESPONSE,
      status: "2_initiated",
      data: {
        ...HOSTNAME_RESPONSE.data,
        result: {
          ...HOSTNAME_RESPONSE.data.result,
          ssl: {
            status: "pending_validation",
            validation_records: [{ txt_name: "_acme-challenge.shop.acme.dev" }],
          },
        },
      },
    };
    const { layer, out } = setup({ response });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toBe(
        unverifiedTargetBanner() +
          "Custom hostname verification in-progress; please configure the appropriate DNS entries and request re-verification.\n" +
          "Required outstanding validation records:\n",
      );
      expect(out.stderrText).not.toContain("undefined");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits YAML to stdout for -o yaml", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      // YAML output lowercases the whole field name.
      expect(out.stdoutText).toContain("customhostname: shop.acme.dev");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits TOML to stdout for -o toml", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      // TOML output uses PascalCase field names.
      expect(out.stdoutText).toContain('CustomHostname = "shop.acme.dev"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits KEY=VALUE lines for -o env", () => {
    const { layer, out } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stdoutText).toContain('CUSTOM_HOSTNAME="shop.acme.dev"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats -o pretty as text mode (status to stderr only)", () => {
    const { layer, out } = setup({ outputFlag: "pretty" });
    return Effect.gen(function* () {
      yield* domainsGet(baseFlags);
      expect(out.stderrText).toContain("Custom hostname configuration not started.");
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with DomainsUnexpectedStatusError on HTTP 503", () => {
    const { layer, telemetry, linkedProjectCache } = setup({ status: 503 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsGet(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("DomainsUnexpectedStatusError");
        expect(causeText).toContain("unexpected get hostname status 503");
      }
      // PersistentPostRun still fires on failure.
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the entitlement_required envelope's entitlement on 400", () => {
    const { layer, out, analytics, api } = setup({
      status: 400,
      response: {
        message:
          "Custom domains require the Custom Domain add-on, available on the Pro plan and above.",
        error: {
          code: "entitlement_required",
          feature: "custom_domain",
          upgrade_url: "https://supabase.com/dashboard/org/env-org/billing",
        },
      },
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(domainsGet(baseFlags));
      expect(error).toMatchObject({
        entitlement: {
          feature: "custom_domain",
          upgrade_url:
            "https://supabase.com/dashboard/org/env-org/billing?panel=subscriptionPlan&source=cli",
        },
      });
      expect(api.requests).toHaveLength(1);
      assertPermissionDrift({ command: "domains get", requests: api.requests });
      expect(out.stderrText).not.toContain("Plans and add-ons:");
      expect(
        analytics.captured.filter(({ event }) => event === "cli_command_executed"),
      ).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("plain 404 without envelope produces no upgrade hint", () => {
    const { layer, out, analytics, api } = setup({
      status: 404,
      response: { message: "not found" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsGet(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(api.requests).toHaveLength(1);
      expect(
        analytics.captured.filter(({ event }) => event === "cli_command_executed"),
      ).toHaveLength(1);
      expect(analytics.captured.map(({ event }) => event)).not.toContain("cli_upgrade_suggested");
      expect(out.stderrText).not.toContain("Plans and add-ons:");
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps an HTTP error without a spinner in json mode", () => {
    const { layer, out } = setup({ format: "json", status: 503 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsGet(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.progressEvents).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with DomainsNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsGet(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("DomainsNetworkError");
        expect(causeText).toContain("failed to get custom hostname");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "picks the project, fetches the hostname config and fills the linked-project cache through the real layers",
    () => {
      const out = mockOutput({ promptSelectResponses: [VALID_REF] });
      const api = mockCommandPlatformApi({
        handler: (request) => {
          const route = `${request.method} ${request.url}`;
          if (route === "GET https://api.supabase.com/v1/projects") {
            return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
          }
          if (route === `GET https://api.supabase.com/v1/projects/${VALID_REF}`) {
            return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
          }
          if (route === `GET https://api.supabase.com/v1/projects/${VALID_REF}/custom-hostname`) {
            return Effect.succeed(jsonResponse(request, 200, HOSTNAME_RESPONSE));
          }
          return Effect.succeed(jsonResponse(request, 404, { message: "unexpected request" }));
        },
      });
      const cliSettings = mockCommandSettings({
        workdir: tempRoot.current,
        projectId: Option.none(),
      });
      const layer = buildTestRuntime({
        out,
        api,
        cliSettings,
        tty: mockTty({ stdinIsTty: true }),
        linkedProjectCache: realLinkedProjectCache({
          httpClient: api.httpClientLayer,
          cliSettings,
        }),
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
        expect(yield* fs.exists(cachePath)).toBe(false);
        yield* domainsGet(baseFlags);
        expect(out.stderrText).toContain("Custom hostname configuration not started.");
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/v1/projects",
          `GET https://api.supabase.com/v1/projects/${VALID_REF}/custom-hostname`,
          `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
        ]);
        expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
          ref: VALID_REF,
        });
        assertPermissionDrift({ command: "domains get", requests: api.requests, exact: true });
      }).pipe(Effect.provide(layer));
    },
  );
});

describeHostedTargetSelection("domains get", {
  respond: (request) => Effect.succeed(jsonResponse(request, 200, HOSTNAME_RESPONSE)),
  run: (flags) => domainsGet({ ...baseFlags, ...flags }),
});
