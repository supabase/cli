import { describe, expect, it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";

import { describeHostedConsent } from "../../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../../tests/helpers/hosted-target-selection.ts";
import { mockOutput } from "../../../../../tests/helpers/mocks.ts";
import {
  type ApiHandler,
  buildTestRuntime,
  jsonResponse,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
  useTempWorkdir,
  VALID_REF,
} from "../../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../../tests/helpers/permission-drift.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../../command-internal/command-executor.ts";
import { type GLOBAL_OUTPUT_FORMATS, YesFlag } from "../../../../command-internal/global-flags.ts";
import { OutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { TargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import {
  EnvNotEnabledError,
  EnvPermissionDeniedError,
  EnvRootProjectRequiredError,
  EnvUnsetInputError,
  EnvUnsetNotFoundError,
  EnvUnsetOutputFlagUnsupportedError,
} from "../env.errors.ts";
import { envUnsetCommand, envUnsetDeclaration, type EnvUnsetFlags } from "./unset.command.ts";

const envUnset = (flags: EnvUnsetFlags) =>
  CommandExecutor.use((executor) => executor.run(envUnsetDeclaration, flags, Layer.empty)).pipe(
    Effect.provideService(
      OutputFlagPolicy,
      Option.getOrThrow(Context.getOption(envUnsetCommand.annotations, OutputFlagPolicy)),
    ),
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["env", "unset"])]),
  );

const VARIANT = { environmentsEnabled: true } as const;
const TIMESTAMPS = {
  created_at: "2026-11-30T00:00:00.000Z",
  updated_at: "2026-12-01T10:22:05.000Z",
};
const SECRETS = {
  data: [{ type: "environment_secret", id: "STRIPE_SECRET_KEY", attributes: TIMESTAMPS }],
};
const VARIABLES = {
  data: [
    {
      type: "environment_variable",
      id: "SITE_URL",
      attributes: { value: "https://preview.example.com", ...TIMESTAMPS },
    },
  ],
};

interface Reply {
  readonly status: number;
  readonly body?: unknown;
}

/** Answers both lists, and the delete with `remove` (204 by default). */
const respond =
  (remove: Reply = { status: 204 }) =>
  (request: Parameters<ApiHandler>[0]) => {
    if (request.method === "DELETE") {
      return Effect.succeed(jsonResponse(request, remove.status, remove.body ?? null));
    }
    return Effect.succeed(
      jsonResponse(request, 200, request.url.endsWith("/secrets") ? SECRETS : VARIABLES),
    );
  };

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly handler?: ApiHandler;
  readonly network?: "fail";
  readonly outputFlag?: (typeof GLOBAL_OUTPUT_FORMATS)[number];
}

const tempRoot = useTempWorkdir("supabase-env-unset-int-");

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    network: opts.network,
    handler: opts.handler ?? respond(),
  });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings: mockCommandSettings({
        workdir: tempRoot.current,
        projectId: Option.some(VALID_REF),
      }),
      telemetry: telemetry.layer,
      linkedProjectCache: linkedProjectCache.layer,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
    }),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );
  return { layer, out, api, telemetry, linkedProjectCache };
}

const flagsFor = (overrides: Partial<EnvUnsetFlags> = {}): EnvUnsetFlags => ({
  remote: Option.none(),
  projectRef: Option.none(),
  name: "STRIPE_SECRET_KEY",
  environment: "development",
  ...overrides,
});

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  });

const deletes = (api: ReturnType<typeof setup>["api"]) =>
  api.requests
    .filter((request) => request.method === "DELETE")
    .map((request) => new URL(request.url).pathname);

const errorBody = (status: number, error: Record<string, unknown>): Reply => ({
  status,
  body: { error },
});

describe("env unset integration", () => {
  it.effect("unsets a secret through the secrets endpoint", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* envUnset(flagsFor());
      expect(deletes(api)).toEqual([
        `/v2/projects/${VALID_REF}/environments/development/secrets/STRIPE_SECRET_KEY`,
      ]);
      expect(out.stdoutText).toContain(
        "Unset secret STRIPE_SECRET_KEY on the development environment. Branches that use it lose the value on their next deploy.",
      );
      assertPermissionDrift({ command: "env unset", requests: api.requests, variant: VARIANT });
    }).pipe(Effect.provide(layer));
  });

  it.effect("unsets a variable through the variables endpoint", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* envUnset(flagsFor({ name: "SITE_URL", environment: "production" }));
      expect(deletes(api)).toEqual([
        `/v2/projects/${VALID_REF}/environments/production/variables/SITE_URL`,
      ]);
      expect(out.stdoutText).toContain("Unset variable SITE_URL on the production environment.");
      assertPermissionDrift({ command: "env unset", requests: api.requests, variant: VARIANT });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["json", "stream-json"] as const)("writes one %s result", (format) => {
    const { layer, out } = setup({ format });
    return Effect.gen(function* () {
      yield* envUnset(flagsFor({ name: "SITE_URL" }));
      const result =
        format === "json"
          ? JSON.parse(out.stdoutText)
          : out.events.find((event) => event.type === "result")?.data;
      expect(result).toEqual({
        project_ref: VALID_REF,
        environment: "development",
        name: "SITE_URL",
        kind: "variable",
        message: "Finished supabase env unset.",
      });
      expect(out.stdoutText).not.toContain("Branches that use it");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails before any delete when the name is in neither list", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const error = yield* failureOf(envUnset(flagsFor({ name: "MISSING_NAME" })));
      expect(error).toBeInstanceOf(EnvUnsetNotFoundError);
      if (error instanceof EnvUnsetNotFoundError) {
        expect(error.message).toContain("MISSING_NAME");
        expect(error.suggestion).toContain("supabase env list --environment development");
      }
      expect(deletes(api)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports not found when the name disappears before the delete", () => {
    const { layer } = setup({
      handler: respond(errorBody(404, { code: "environment_secret_not_found", message: "Gone" })),
    });
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor()))).toBeInstanceOf(EnvUnsetNotFoundError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an invalid name before any request", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor({ name: "1BAD" })))).toBeInstanceOf(
        EnvUnsetInputError,
      );
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "STRIPE_SECRET_KEY", scope: "secrets:write", permission: "environment_secrets_write" },
    { name: "SITE_URL", scope: "environment:write", permission: "environment_variables_write" },
  ] as const)("names the missing permission and scope when deleting $name is denied", (row) => {
    const { layer } = setup({
      handler: respond(
        errorBody(403, {
          code: "forbidden",
          message: "Forbidden",
          missing_permissions: [row.permission],
        }),
      ),
    });
    return Effect.gen(function* () {
      const error = yield* failureOf(envUnset(flagsFor({ name: row.name })));
      expect(error).toBeInstanceOf(EnvPermissionDeniedError);
      if (error instanceof EnvPermissionDeniedError) {
        expect(error.message).toContain(row.permission);
        expect(error.suggestion).toContain(`\`${row.scope}\``);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("explains when environments aren't enabled for the organization", () => {
    const { layer } = setup({
      handler: respond(
        errorBody(403, {
          code: "forbidden",
          message: "Forbidden",
          description: "Environment variables aren't enabled for this account yet",
        }),
      ),
    });
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor()))).toBeInstanceOf(EnvNotEnabledError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("explains a branch ref on delete", () => {
    const { layer } = setup({
      handler: respond(
        errorBody(400, { code: "environment_root_project_required", message: "Root project" }),
      ),
    });
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor()))).toBeInstanceOf(EnvRootProjectRequiredError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with an unexpected-status error and still flushes telemetry", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      handler: respond(errorBody(500, { code: "internal_server_error", message: "Boom" })),
    });
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor()))).toMatchObject({
        _tag: "EnvUnsetUnexpectedStatusError",
        status: 500,
      });
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with a transport error when the network is down", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      expect(yield* failureOf(envUnset(flagsFor()))).toMatchObject({
        _tag: "EnvListNetworkError",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects every -o/--output value before calling the API", () => {
    const run = (outputFlag: (typeof GLOBAL_OUTPUT_FORMATS)[number]) => {
      const { layer, api } = setup({ outputFlag });
      return Effect.gen(function* () {
        expect(yield* failureOf(envUnset(flagsFor()))).toBeInstanceOf(
          EnvUnsetOutputFlagUnsupportedError,
        );
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    };
    return Effect.forEach(["json", "yaml", "toml", "env", "pretty"] as const, run, {
      discard: true,
    });
  });
});

describeHostedConsent("env unset", {
  command: envUnsetCommand,
  refusesOutputFlag: true,
  api: { handler: respond() },
  invoke: () => ({
    run: envUnset(flagsFor({ remote: Option.some({ _tag: "Ref", ref: VALID_REF }) })),
  }),
});

describeHostedTargetSelection("env unset", {
  mode: "parent",
  variant: VARIANT,
  respond: respond(),
  run: (flags) => envUnset({ ...flagsFor(), ...flags }),
});
