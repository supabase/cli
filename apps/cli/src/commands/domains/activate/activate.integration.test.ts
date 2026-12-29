import { type V1GetHostnameConfigOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option, FileSystem, Schema } from "effect";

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
} from "../../../../tests/helpers/command-mocks.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { domainsActivateDelivery, type DomainsActivateFlags } from "./activate.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";

const domainsActivate = (flags: DomainsActivateFlags) =>
  CommandExecutor.use((executor) => executor.run(domainsActivateDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["domains", "activate"])]),
  );

const HOSTNAME_RESPONSE: typeof V1GetHostnameConfigOutput.Type = {
  status: "5_services_reconfigured",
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

const tempRoot = useTempWorkdir("supabase-domains-activate-int-");

const buildRuntime = (opts: Parameters<typeof buildTestRuntime>[0]) =>
  Layer.mergeAll(
    buildTestRuntime(opts),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = mockAnalytics();
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 201, body: opts.response ?? HOSTNAME_RESPONSE },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = buildRuntime({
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

describe("domains activate integration", () => {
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
      const error = yield* Effect.flip(domainsActivate(baseFlags));
      expect(error).toMatchObject({
        entitlement: {
          feature: "custom_domain",
          upgrade_url:
            "https://supabase.com/dashboard/org/env-org/billing?panel=subscriptionPlan&source=cli",
        },
      });
      expect(api.requests).toHaveLength(1);
      assertPermissionDrift({ command: "domains activate", requests: api.requests });
      expect(out.stderrText).not.toContain("Plans and add-ons:");
      expect(
        analytics.captured.filter(({ event }) => event === "cli_command_executed"),
      ).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints the completion status to stderr in text mode", () => {
    const { layer, out, api, telemetry, linkedProjectCache } = setup();
    return Effect.gen(function* () {
      yield* domainsActivate(baseFlags);
      expect(out.stderrText).toContain(
        "Custom hostname setup completed. Project is now accessible at shop.acme.dev.",
      );
      expect(out.stdoutText).toBe("");
      expect(api.requests[0]?.url).toContain("/custom-hostname/activate");
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
      assertPermissionDrift({ command: "domains activate", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured success object for --output-format json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* domainsActivate(baseFlags);
      const result = yield* decodeJson(out.stdoutText);
      expect(result).toMatchObject({ status: "5_services_reconfigured" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits indented JSON to stdout for -o json", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* domainsActivate(baseFlags);
      expect(out.stdoutText.startsWith("{")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with DomainsUnexpectedStatusError on HTTP 503", () => {
    const { layer, telemetry } = setup({ status: 503 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsActivate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("unexpected activate hostname status 503");
      }
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with DomainsNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsActivate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to activate custom hostname");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps an HTTP error without a spinner in json mode", () => {
    const { layer, out } = setup({ format: "json", status: 503 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(domainsActivate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.progressEvents).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "picks the project, activates the hostname and fills the linked-project cache through the real layers",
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
          if (
            route ===
            `POST https://api.supabase.com/v1/projects/${VALID_REF}/custom-hostname/activate`
          ) {
            return Effect.succeed(jsonResponse(request, 201, HOSTNAME_RESPONSE));
          }
          return Effect.succeed(jsonResponse(request, 404, { message: "unexpected request" }));
        },
      });
      const cliSettings = mockCommandSettings({
        workdir: tempRoot.current,
        projectId: Option.none(),
      });
      const layer = buildRuntime({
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
        yield* domainsActivate(baseFlags);
        expect(out.stderrText).toContain(
          "Custom hostname setup completed. Project is now accessible at shop.acme.dev.",
        );
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/v1/projects",
          `POST https://api.supabase.com/v1/projects/${VALID_REF}/custom-hostname/activate`,
          `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
        ]);
        expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
          ref: VALID_REF,
        });
        assertPermissionDrift({ command: "domains activate", requests: api.requests, exact: true });
      }).pipe(Effect.provide(layer));
    },
  );
});

describeHostedConsent("domains activate", {
  promptDetail: "Third-party auth providers stop working on the Supabase-provisioned subdomain.",
  api: { response: { status: 201, body: HOSTNAME_RESPONSE } },
  invoke: () => ({ run: domainsActivate(baseFlags) }),
});

describeHostedTargetSelection("domains activate", {
  respond: (request) => Effect.succeed(jsonResponse(request, 201, HOSTNAME_RESPONSE)),
  run: (flags) => domainsActivate({ ...baseFlags, ...flags }),
});
