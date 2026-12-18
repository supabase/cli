import { describe, expect, it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";

import { describeHostedTargetSelection } from "../../../../../tests/helpers/hosted-target-selection.ts";
import { mockOutput } from "../../../../../tests/helpers/mocks.ts";
import {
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
import type { GLOBAL_OUTPUT_FORMATS } from "../../../../command-internal/global-flags.ts";
import { OutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { TargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import {
  EnvListOutputFlagUnsupportedError,
  EnvNotEnabledError,
  EnvPermissionDeniedError,
} from "../env.errors.ts";
import { envListCommand, envListDeclaration, type EnvListFlags } from "./list.command.ts";

const envList = (flags: EnvListFlags) =>
  CommandExecutor.use((executor) => executor.run(envListDeclaration, flags, Layer.empty)).pipe(
    Effect.provideService(
      OutputFlagPolicy,
      Option.getOrThrow(Context.getOption(envListCommand.annotations, OutputFlagPolicy)),
    ),
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["env", "list"])]),
  );

const VARIANT = { environmentsEnabled: true } as const;
const CREATED = "2026-11-30T00:00:00.000Z";
const UPDATED = "2026-12-01T10:22:05.000Z";

const secret = (name: string) => ({
  type: "environment_secret",
  id: name,
  attributes: { created_at: CREATED, updated_at: UPDATED },
});
const variable = (name: string, value: string) => ({
  type: "environment_variable",
  id: name,
  attributes: { value, created_at: CREATED, updated_at: UPDATED },
});

const SECRETS = { data: [secret("STRIPE_SECRET_KEY")] };
const VARIABLES = {
  data: [variable("SITE_URL", "https://preview.example.com"), variable("API_URL", "https://api")],
};

interface Reply {
  readonly status?: number;
  readonly body: unknown;
}

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly secrets?: Reply;
  readonly variables?: Reply;
  readonly network?: "fail";
  readonly outputFlag?: (typeof GLOBAL_OUTPUT_FORMATS)[number];
}

const tempRoot = useTempWorkdir("supabase-env-list-int-");

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const secrets = opts.secrets ?? { body: SECRETS };
  const variables = opts.variables ?? { body: VARIABLES };
  const api = mockCommandPlatformApi({
    network: opts.network,
    handler: (request) => {
      const reply = request.url.endsWith("/secrets") ? secrets : variables;
      return Effect.succeed(jsonResponse(request, reply.status ?? 200, reply.body));
    },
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
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "none" }),
  );
  return { layer, out, api, telemetry, linkedProjectCache };
}

const flagsFor = (overrides: Partial<EnvListFlags> = {}): EnvListFlags => ({
  remote: Option.none(),
  projectRef: Option.none(),
  environment: "development",
  ...overrides,
});

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  });

const forbidden = (extra: Record<string, unknown>) => ({
  status: 403,
  body: { error: { code: "forbidden", message: "Forbidden", ...extra } },
});

describe("env list integration", () => {
  it.effect("lists secrets and variables in one table, sorted by name", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* envList(flagsFor());
      const lines = out.stdoutText.split("\n");
      const row = (name: string) => lines.find((line) => line.includes(name)) ?? "";
      expect(out.stdoutText).toContain("UPDATED AT (UTC)");
      expect(row("API_URL")).toContain("https://api");
      expect(row("SITE_URL")).toContain("https://preview.example.com");
      expect(row("STRIPE_SECRET_KEY")).toContain("(secret)");
      expect(row("STRIPE_SECRET_KEY")).toContain("2026-12-01 10:22:05");
      const order = ["API_URL", "SITE_URL", "STRIPE_SECRET_KEY"].map((name) =>
        out.stdoutText.indexOf(name),
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(
        api.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`),
      ).toEqual(
        expect.arrayContaining([
          `GET /v2/projects/${VALID_REF}/environments/development/secrets`,
          `GET /v2/projects/${VALID_REF}/environments/development/variables`,
        ]),
      );
      assertPermissionDrift({
        command: "env list",
        requests: api.requests,
        exact: true,
        variant: VARIANT,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["json", "stream-json"] as const)(
    "writes one %s result with no value key for secrets",
    (format) => {
      const { layer, out } = setup({ format, secrets: { body: { data: [secret("B_SECRET")] } } });
      return Effect.gen(function* () {
        yield* envList(flagsFor({ environment: "production" }));
        const result =
          format === "json"
            ? JSON.parse(out.stdoutText)
            : out.events.find((event) => event.type === "result")?.data;
        expect(result).toEqual({
          project_ref: VALID_REF,
          environment: "production",
          entries: [
            {
              name: "API_URL",
              kind: "variable",
              value: "https://api",
              created_at: CREATED,
              updated_at: UPDATED,
            },
            { name: "B_SECRET", kind: "secret", created_at: CREATED, updated_at: UPDATED },
            {
              name: "SITE_URL",
              kind: "variable",
              value: "https://preview.example.com",
              created_at: CREATED,
              updated_at: UPDATED,
            },
          ],
        });
        expect(out.stdoutText).not.toContain("UPDATED AT");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("says so on stderr when the environment is empty", () => {
    const { layer, out } = setup({
      secrets: { body: { data: [] } },
      variables: { body: { data: [] } },
    });
    return Effect.gen(function* () {
      yield* envList(flagsFor());
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toContain("No secrets or variables on the development environment.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("returns an empty entries list in json mode without the stderr notice", () => {
    const { layer, out } = setup({
      format: "json",
      secrets: { body: { data: [] } },
      variables: { body: { data: [] } },
    });
    return Effect.gen(function* () {
      yield* envList(flagsFor());
      expect(JSON.parse(out.stdoutText).entries).toEqual([]);
      expect(out.stderrText).not.toContain("No secrets or variables");
    }).pipe(Effect.provide(layer));
  });

  it.effect("escapes control characters in variable values", () => {
    const { layer, out } = setup({
      variables: { body: { data: [variable("BANNER", "line one\nline two\u001b[31m")] } },
    });
    return Effect.gen(function* () {
      yield* envList(flagsFor());
      expect(out.stdoutText).not.toContain("\u001b[31m");
      expect(out.stdoutText).not.toContain("line one\nline two");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { list: "secrets", scope: "secrets:read", permission: "environment_secrets_read" },
    { list: "variables", scope: "environment:read", permission: "environment_variables_read" },
  ] as const)("names the missing permission and scope when $list is denied", (row) => {
    const denied = forbidden({
      description: `Missing required permission(s): ${row.permission}`,
      missing_permissions: [row.permission],
    });
    const { layer } = setup(row.list === "secrets" ? { secrets: denied } : { variables: denied });
    return Effect.gen(function* () {
      const error = yield* failureOf(envList(flagsFor()));
      expect(error).toBeInstanceOf(EnvPermissionDeniedError);
      if (error instanceof EnvPermissionDeniedError) {
        expect(error.message).toContain(row.permission);
        expect(error.suggestion).toContain(`\`${row.scope}\``);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("explains when environments aren't enabled for the organization", () => {
    const off = forbidden({
      description: "Environment variables aren't enabled for this account yet",
    });
    const { layer } = setup({ secrets: off, variables: off });
    return Effect.gen(function* () {
      expect(yield* failureOf(envList(flagsFor()))).toBeInstanceOf(EnvNotEnabledError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with an unexpected-status error and still flushes telemetry", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      variables: { status: 500, body: { error: { code: "internal_server_error" } } },
    });
    return Effect.gen(function* () {
      const error = yield* failureOf(envList(flagsFor()));
      expect(error).toMatchObject({ _tag: "EnvListUnexpectedStatusError", status: 500 });
      expect(String((error as Error).message)).toContain("listing the environment's variables");
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with a transport error when the network is down", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      expect(yield* failureOf(envList(flagsFor()))).toMatchObject({ _tag: "EnvListNetworkError" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects every -o/--output value before calling the API", () => {
    const run = (outputFlag: (typeof GLOBAL_OUTPUT_FORMATS)[number]) => {
      const { layer, api } = setup({ outputFlag });
      return Effect.gen(function* () {
        const error = yield* failureOf(envList(flagsFor()));
        expect(error).toBeInstanceOf(EnvListOutputFlagUnsupportedError);
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    };
    return Effect.forEach(["json", "yaml", "toml", "env", "pretty"] as const, run, {
      discard: true,
    });
  });
});

describeHostedTargetSelection("env list", {
  mode: "parent",
  variant: VARIANT,
  respond: (request) =>
    Effect.succeed(
      jsonResponse(request, 200, request.url.endsWith("/secrets") ? SECRETS : VARIABLES),
    ),
  run: (flags) => envList({ ...flagsFor(), ...flags }),
});
