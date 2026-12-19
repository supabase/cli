import { describe, expect, it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";

import { describeHostedConsent } from "../../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../../tests/helpers/hosted-target-selection.ts";
import { mockOutput, mockStdin } from "../../../../../tests/helpers/mocks.ts";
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
import { YesFlag } from "../../../../command-internal/global-flags.ts";
import { OutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { EnvSetOutputFlagUnsupportedError } from "../env.errors.ts";
import { TargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import { envSetCommand, envSetDeclaration, type EnvSetFlags } from "./set.command.ts";

const envSet = (flags: EnvSetFlags) =>
  CommandExecutor.use((executor) => executor.run(envSetDeclaration, flags, Layer.empty)).pipe(
    Effect.provideService(
      OutputFlagPolicy,
      Option.getOrThrow(Context.getOption(envSetCommand.annotations, OutputFlagPolicy)),
    ),
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["env", "set"])]),
  );

const VARIANT = { environmentsEnabled: true } as const;
const TIMESTAMPS = {
  created_at: "2026-11-30T00:00:00.000Z",
  updated_at: "2026-11-30T00:00:00.000Z",
};
const SECRET_RESPONSE = {
  data: { type: "environment_secret", id: "STRIPE_SECRET_KEY", attributes: TIMESTAMPS },
};
const VARIABLE_RESPONSE = {
  data: {
    type: "environment_variable",
    id: "SITE_URL",
    attributes: { value: "https://preview.example.com", ...TIMESTAMPS },
  },
};

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly status?: number;
  readonly body?: unknown;
  readonly network?: "fail";
  readonly stdinIsTty?: boolean;
  readonly pipedInput?: string;
  readonly promptPasswordResponses?: ReadonlyArray<string>;
  readonly promptTextResponses?: ReadonlyArray<string>;
  readonly outputFlag?: "json" | "yaml" | "toml" | "env" | "pretty";
}

const tempRoot = useTempWorkdir("supabase-env-set-int-");

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({
    format: opts.format ?? "text",
    promptPasswordResponses: opts.promptPasswordResponses,
    promptTextResponses: opts.promptTextResponses,
  });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.body ?? SECRET_RESPONSE },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: Option.some(VALID_REF),
  });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      telemetry: telemetry.layer,
      linkedProjectCache: linkedProjectCache.layer,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
    }),
    mockStdin(opts.stdinIsTty ?? false, opts.pipedInput),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );
  return { layer, out, api, telemetry, linkedProjectCache };
}

const flagsFor = (overrides: Partial<EnvSetFlags> = {}): EnvSetFlags => ({
  remote: Option.none(),
  projectRef: Option.none(),
  name: "STRIPE_SECRET_KEY",
  value: Option.none(),
  environment: "development",
  visible: false,
  ...overrides,
});

const failureText = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
  });

describe("env set integration", () => {
  it.effect("writes a piped secret to the environment without its trailing line break", () => {
    const { layer, out, api } = setup({ pipedInput: "sk_test_123\n" });
    return Effect.gen(function* () {
      yield* envSet(flagsFor());
      const put = api.requests.find((request) => request.method === "PUT");
      expect(put?.url).toContain(
        `/v2/projects/${VALID_REF}/environments/development/secrets/STRIPE_SECRET_KEY`,
      );
      expect(put?.body).toEqual({
        data: { type: "environment_secret", attributes: { value: "sk_test_123" } },
      });
      expect(out.stdoutText).toContain(
        "Set secret STRIPE_SECRET_KEY on the development environment.",
      );
      expect(out.stdoutText).not.toContain("sk_test_123");
      expect(out.stderrText).not.toContain("sk_test_123");
      assertPermissionDrift({
        command: "env set",
        requests: api.requests,
        exact: true,
        variant: VARIANT,
        activeFlags: { visible: false },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("prompts for a masked secret when stdin is a TTY", () => {
    const { layer, api } = setup({ stdinIsTty: true, promptPasswordResponses: ["sk_live_456"] });
    return Effect.gen(function* () {
      yield* envSet(flagsFor({ environment: "production" }));
      const put = api.requests.find((request) => request.method === "PUT");
      expect(put?.url).toContain("/environments/production/secrets/STRIPE_SECRET_KEY");
      expect(put?.body).toEqual({
        data: { type: "environment_secret", attributes: { value: "sk_live_456" } },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes a visible variable from its argument", () => {
    const { layer, api } = setup({ body: VARIABLE_RESPONSE });
    return Effect.gen(function* () {
      yield* envSet(
        flagsFor({
          name: "SITE_URL",
          value: Option.some("https://preview.example.com"),
          visible: true,
        }),
      );
      const put = api.requests.find((request) => request.method === "PUT");
      expect(put?.url).toContain("/environments/development/variables/SITE_URL");
      expect(put?.body).toEqual({
        data: {
          type: "environment_variable",
          attributes: { value: "https://preview.example.com" },
        },
      });
      assertPermissionDrift({
        command: "env set",
        requests: api.requests,
        exact: true,
        variant: VARIANT,
        activeFlags: { visible: true },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("prompts for a visible variable in plain text when no value is given", () => {
    const { layer, api } = setup({
      body: VARIABLE_RESPONSE,
      stdinIsTty: true,
      promptTextResponses: ["https://preview.example.com"],
    });
    return Effect.gen(function* () {
      yield* envSet(flagsFor({ name: "SITE_URL", visible: true }));
      const put = api.requests.find((request) => request.method === "PUT");
      expect(put?.url).toContain("/variables/SITE_URL");
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes a structured result without the value in json mode", () => {
    const { layer, out } = setup({ format: "json", pipedInput: "sk_test_123" });
    return Effect.gen(function* () {
      yield* envSet(flagsFor());
      expect(JSON.parse(out.stdoutText)).toEqual({
        project_ref: VALID_REF,
        environment: "development",
        name: "STRIPE_SECRET_KEY",
        kind: "secret",
        message: "Finished supabase env set.",
      });
      expect(out.stdoutText).not.toContain("sk_test_123");
      expect(out.stdoutText).not.toContain("Branches that use it");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a secret value passed as an argument before any request", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor({ value: Option.some("sk_test_123") })));
      expect(text).toContain("EnvSetSecretArgumentError");
      expect(text).not.toContain("sk_test_123");
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    ["SUPABASE_URL", "cannot start with SUPABASE_"],
    ["1PASSWORD", "cannot start with a digit"],
    ["API-KEY", "letters, digits and underscores"],
  ])("refuses the name %s before any request", ([name, reason]) => {
    const { layer, api } = setup({ pipedInput: "value" });
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor({ name })));
      expect(text).toContain("EnvSetInputError");
      expect(text).toContain(reason);
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    ["an empty value", "", "The value is empty"],
    ["a multi-line value", "-----BEGIN KEY-----\nabc\n-----END KEY-----", "single line"],
  ])("refuses %s without echoing it", ([, pipedInput, reason]) => {
    const { layer, api } = setup({ pipedInput });
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor()));
      expect(text).toContain("EnvSetInputError");
      expect(text).toContain(reason);
      expect(text).not.toContain("BEGIN KEY");
      expect(api.requests.filter((request) => request.method === "PUT")).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with an unexpected-status error and still flushes telemetry", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      status: 409,
      body: { message: "The name belongs to a variable of the environment" },
      pipedInput: "sk_test_123",
    });
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor()));
      expect(text).toContain("EnvSetUnexpectedStatusError");
      expect(text).toContain("Unexpected status 409");
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      case: "the feature flag is off",
      status: 403,
      error: {
        code: "forbidden",
        message: "Forbidden",
        description: "Environment variables aren't enabled for this account yet",
      },
      expected: ["EnvNotEnabledError", "aren't enabled for this organization yet"],
    },
    {
      case: "the ref is a branch",
      status: 400,
      error: {
        code: "environment_root_project_required",
        message: "Environments belong to the root project",
      },
      expected: ["EnvRootProjectRequiredError", "parent project"],
    },
    {
      case: "a permission is missing",
      status: 403,
      error: {
        code: "forbidden",
        message: "Forbidden",
        description: "Missing required permission(s): environment_secrets_write",
        missing_permissions: ["environment_secrets_write"],
      },
      expected: ["EnvPermissionDeniedError", "environment_secrets_write", "`secrets:write`"],
    },
  ])("explains the failure when $case", ({ status, error, expected }) => {
    const { layer } = setup({ status, body: { error }, pipedInput: "sk_test_123" });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(envSet(flagsFor()));
      const { _tag, message, suggestion } = error as {
        _tag: string;
        message: string;
        suggestion?: string;
      };
      const text = [_tag, message, suggestion].join("\n");
      for (const fragment of expected) expect(text).toContain(fragment);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps any other 403 as an unexpected-status error", () => {
    const { layer } = setup({
      status: 403,
      body: { error: { code: "forbidden", message: "Forbidden", description: "No access" } },
      pipedInput: "sk_test_123",
    });
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor()));
      expect(text).toContain("EnvSetUnexpectedStatusError");
      expect(text).toContain("Unexpected status 403");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects every -o/--output value before reading the value or calling the API", () => {
    const run = (outputFlag: NonNullable<SetupOpts["outputFlag"]>) => {
      const { layer, api } = setup({ outputFlag, pipedInput: "sk_test_123" });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(envSet(flagsFor()));
        expect(error).toBeInstanceOf(EnvSetOutputFlagUnsupportedError);
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    };
    return Effect.forEach(["json", "yaml", "toml", "env", "pretty"] as const, run, {
      discard: true,
    });
  });

  it.effect("fails with a transport error when the network is down", () => {
    const { layer } = setup({ network: "fail", pipedInput: "sk_test_123" });
    return Effect.gen(function* () {
      const text = yield* failureText(envSet(flagsFor()));
      expect(text).toContain("EnvSetNetworkError");
    }).pipe(Effect.provide(layer));
  });
});

describeHostedConsent("env set", {
  command: envSetCommand,
  refusesOutputFlag: true,
  api: { response: { status: 200, body: SECRET_RESPONSE } },
  invoke: () => ({
    run: envSet(flagsFor({ remote: Option.some({ _tag: "Ref", ref: VALID_REF }) })).pipe(
      Effect.provide(mockStdin(false, "sk_test_123")),
    ),
  }),
});

describeHostedTargetSelection("env set", {
  mode: "parent",
  variant: VARIANT,
  activeFlags: { visible: false },
  respond: (request) => Effect.succeed(jsonResponse(request, 200, SECRET_RESPONSE)),
  run: (flags) =>
    envSet({ ...flagsFor(), ...flags }).pipe(Effect.provide(mockStdin(false, "sk_test_123"))),
});
