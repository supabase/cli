import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Schema,
} from "effect";

import { YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import {
  mockOutput,
  mockRuntimeInfo,
  mockTty,
  processEnvLayer,
} from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockCommandPlatformApi,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { DebugLogger } from "../../../shared/output/debug-logger.service.ts";
import { classifyCliCauseActionability } from "../../../shared/telemetry/error-actionability.ts";
import { secretsSetDeclaration, type SecretsSetFlags } from "./set.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

const secretsSet = (flags: SecretsSetFlags) =>
  CommandExecutor.use((executor) => executor.run(secretsSetDeclaration, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["secrets", "set"])]),
  );

function mockDebugLoggerTracked() {
  const messages: Array<string> = [];
  return {
    messages,
    layer: Layer.succeed(DebugLogger, {
      debug: (message) =>
        Effect.sync(() => {
          messages.push(message);
        }),
      http: () => Effect.void,
    }),
  };
}

function permissionDeniedReadLayer(name: string) {
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const target = yield* tempPath(name);
      return FileSystem.FileSystem.of({
        ...real,
        readFileString: (path, encoding) =>
          path === target
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              )
            : real.readFileString(path, encoding),
      });
    }),
  ).pipe(Layer.provide(Platform.layer));
}

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  outputFlag?: "pretty" | "json" | "yaml" | "toml" | "env";
  status?: number;
  handler?: NonNullable<Parameters<typeof mockCommandPlatformApi>[0]>["handler"];
  network?: "fail";
  env?: Record<string, string | undefined>;
  confirm?: boolean;
  /* Temp-root subdirectories for the process cwd and an explicit `--workdir`. */
  cwd?: string;
  workdir?: string;
}

const tempRoot = useTempWorkdir("supabase-secrets-set-int-");

const underTemp = (dir: string | undefined) =>
  dir === undefined ? tempRoot.current : `${tempRoot.current}/${dir}`;

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text", confirmLogout: opts.confirm });
  const api = mockCommandPlatformApi({
    // POST `/v1/projects/{ref}/secrets` returns 201 with no body on success.
    response: { status: opts.status ?? 201, body: null },
    network: opts.network,
    handler: opts.handler,
  });
  const cliSettings = mockCommandSettings({
    workdir: underTemp(opts.workdir),
    explicitWorkdir: opts.workdir !== undefined,
  });
  const debugLogger = mockDebugLoggerTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
      tty: mockTty({ stdinIsTty: opts.confirm !== undefined, stdoutIsTty: false }),
    }),
    mockRuntimeInfo({ cwd: underTemp(opts.cwd) }),
    processEnvLayer(opts.env ?? {}),
    cliConfigValuesTestLayer,
    debugLogger.layer,
    Layer.succeed(YesFlag, opts.confirm === undefined),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );
  return { layer, out, api, debugLogger };
}

const tempPath = (...segments: ReadonlyArray<string>) =>
  Effect.map(Path.Path, (path) => path.join(tempRoot.current, ...segments));

const writeTempFile = (name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(yield* tempPath(name), content);
  });

const writeSupabaseFile = (name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(yield* tempPath("supabase"), { recursive: true });
    yield* fs.writeFileString(yield* tempPath("supabase", name), content);
  });

const writeConfig = (content: string) => writeSupabaseFile("config.toml", content);

const writeSupabaseDotEnv = (content: string) => writeSupabaseFile(".env", content);

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodePostBody = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  { onExcessProperty: "error" },
);

describe("secrets set integration", () => {
  describe("consent", () => {
    it.effect("lists the secret names but never their values in the confirmation", () => {
      const { layer, out, api } = setup({ confirm: true });
      return Effect.gen(function* () {
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=hunter2", "BAR=swordfish"],
        });
        expect(out.promptConfirmCalls[0]?.message).toBe(`Set 2 secrets on project ${VALID_REF}?`);
        expect(out.promptConfirmCalls[0]?.opts?.defaultValue).toBe(false);
        expect(out.stderrText).toContain("Secrets to set:\n • FOO\n • BAR\n");
        expect(out.stderrText).not.toMatch(/hunter2|swordfish/u);
        expect(api.requests).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect("sets a single secret via CLI arg FOO=bar", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar"],
      });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
      expect(out.stdoutText).toBe("Finished supabase secrets set.\n");
      assertPermissionDrift({ command: "secrets set", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("sets multiple secrets via CLI args", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar", "BAZ=qux"],
      });
      const body = yield* decodePostBody(api.requests[0]?.body);
      expect(body).toEqual(
        expect.arrayContaining([
          { name: "FOO", value: "bar" },
          { name: "BAZ", value: "qux" },
        ]),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("batches large secret sets into requests of at most 100", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: Array.from({ length: 150 }, (_, i) => `KEY${i}=value${i}`),
      });
      expect(api.requests).toHaveLength(2);
      const first = yield* decodePostBody(api.requests[0]?.body);
      const second = yield* decodePostBody(api.requests[1]?.body);
      expect(first).toHaveLength(100);
      expect(second).toHaveLength(50);
      const names = new Set([...first, ...second].map((entry) => entry.name));
      for (let i = 0; i < 150; i++) {
        expect(names.has(`KEY${i}`)).toBe(true);
      }
      expect(out.stdoutText).toContain("Finished supabase secrets set.");
      assertPermissionDrift({ command: "secrets set", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("batches 250 secrets into three requests (100/100/50)", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: Array.from({ length: 250 }, (_, i) => `KEY${i}=value${i}`),
      });
      expect(api.requests).toHaveLength(3);
      expect(yield* decodePostBody(api.requests[0]?.body)).toHaveLength(100);
      expect(yield* decodePostBody(api.requests[1]?.body)).toHaveLength(100);
      expect(yield* decodePostBody(api.requests[2]?.body)).toHaveLength(50);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops uploading and delivers one machine error when the second batch fails", () => {
    const value = "partial-upload-redaction-sentinel";
    let posts = 0;
    const { layer, out, api } = setup({
      format: "json",
      handler: (request) => {
        const status = request.method === "POST" && ++posts === 1 ? 201 : 500;
        return Effect.succeed(jsonResponse(request, status, null));
      },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: Array.from({ length: 250 }, (_, i) => `KEY${i}=${value}`),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const uploads = api.requests.filter((request) => request.method === "POST");
      expect(uploads).toHaveLength(2);
      expect(yield* decodePostBody(uploads[0]?.body)).toHaveLength(100);
      expect(yield* decodePostBody(uploads[1]?.body)).toHaveLength(100);
      expect(out.failures).toEqual([
        expect.objectContaining({
          code: "SecretsSetUnexpectedStatusError",
          message: "Unexpected error setting project secrets: null",
        }),
      ]);
      expect(out.stdoutText).toBe("");
      expect(out.messages.filter((message) => message.type === "success")).toEqual([]);
      expect(JSON.stringify([out.failures, out.stderrText, out.messages])).not.toContain(value);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists projects for the picker and fills the real linked-project cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const api = mockCommandPlatformApi({
      handler: (request) => {
        if (request.method === "POST") return Effect.succeed(jsonResponse(request, 201, null));
        return Effect.succeed(
          request.url === "https://api.supabase.com/v1/projects"
            ? jsonResponse(request, 200, [projectResponse(VALID_REF)])
            : jsonResponse(request, 200, projectResponse(VALID_REF)),
        );
      },
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings,
        tty: mockTty({ stdinIsTty: true }),
        linkedProjectCache: realLinkedProjectCache({
          httpClient: api.httpClientLayer,
          cliSettings,
        }),
      }),
      mockRuntimeInfo({ cwd: tempRoot.current }),
      processEnvLayer({}),
      cliConfigValuesTestLayer,
      mockDebugLoggerTracked().layer,
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar"],
      });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "GET https://api.supabase.com/v1/projects",
        `POST https://api.supabase.com/v1/projects/${VALID_REF}/secrets`,
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(api.requests[1]?.body).toEqual([{ name: "FOO", value: "bar" }]);
      expect(out.stdoutText).toBe("Finished supabase secrets set.\n");
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "secrets set", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "rejects the whole upload when a later batch has an invalid entry (no partial update)",
    () => {
      const { layer, api } = setup();
      // Index 120 lands in the second batch (batch 0 covers indices 0-99): a value exceeding
      // the 24576-byte cap there must fail up-front validation before batch 0 (otherwise
      // entirely valid) is ever sent.
      const secrets = Array.from({ length: 150 }, (_, i) =>
        i === 120 ? `KEY${i}=${"x".repeat(24577)}` : `KEY${i}=value${i}`,
      );
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          secretsSet({
            remote: Option.none(),
            projectRef: Option.none(),
            envFile: Option.none(),
            secrets,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SecretsSetInputError");
          const classified = classifyCliCauseActionability(exit.cause);
          expect(classified.error_kind).toBe("user_actionable");
          expect(classified.error_category).toBe("invalid_input");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("sets secrets from --env-file with a relative path (joined to CWD)", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* writeTempFile("myfile.env", "FROM_FILE=fromvalue\n");
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.some("myfile.env"),
        secrets: [],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "FROM_FILE", value: "fromvalue" }]);
      assertPermissionDrift({
        command: "secrets set",
        activeFlags: { "env-file": true },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("sets secrets from --env-file with an absolute path", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* writeTempFile("absolute.env", "ABS=value\n");
      const abs = yield* tempPath("absolute.env");
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.some(abs),
        secrets: [],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "ABS", value: "value" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("CLI args override --env-file entries for the same key", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* writeTempFile("override.env", "FOO=from-file\n");
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.some("override.env"),
        secrets: ["FOO=from-arg"],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "from-arg" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "merges entries from supabase/config.toml [edge_runtime.secrets] ahead of env-file and CLI args",
    () => {
      const { layer, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "config-value"
SHARED = "config-shared"
`,
        );
        yield* writeTempFile(".env-file", "SHARED=envfile-shared\n");
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.some(".env-file"),
          secrets: ["SHARED=cli-shared"],
        });
        const body = yield* decodePostBody(api.requests[0]?.body);
        expect(body).toEqual(
          expect.arrayContaining([
            { name: "FROM_CONFIG", value: "config-value" },
            { name: "SHARED", value: "cli-shared" },
          ]),
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("uses the --workdir project's config and .env, not the process cwd's", () => {
    const { layer, api } = setup({ cwd: "other", workdir: "app" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(yield* tempPath("other", "supabase"), { recursive: true });
      yield* fs.makeDirectory(yield* tempPath("app", "supabase"), { recursive: true });
      yield* writeTempFile("other/supabase/config.toml", '[edge_runtime.secrets]\nLEAK = "cwd"\n');
      yield* writeTempFile("other/supabase/.env", "TOKEN_VAL=cwd-token\nCWD_ONLY_VAL=cwd-only\n");
      yield* writeTempFile(
        "app/supabase/config.toml",
        '[edge_runtime.secrets]\nPLAIN = "workdir"\nTOKEN = "env(TOKEN_VAL)"\nCWD_ONLY = "env(CWD_ONLY_VAL)"\n',
      );
      yield* writeTempFile("app/supabase/.env", "TOKEN_VAL=workdir-token\n");
      yield* writeTempFile("other/args.env", "FROM_FILE=cwd-relative\n");
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.some("args.env"),
        secrets: [],
      });
      expect(api.requests[0]?.body).toEqual([
        { name: "PLAIN", value: "workdir" },
        { name: "TOKEN", value: "workdir-token" },
        { name: "FROM_FILE", value: "cwd-relative" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses neither a parent project nor the cwd project from an explicit --workdir", () => {
    const { layer, api } = setup({ cwd: "other", workdir: "app/nested" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(yield* tempPath("app", "nested"), { recursive: true });
      yield* fs.makeDirectory(yield* tempPath("app", "supabase"), { recursive: true });
      yield* fs.makeDirectory(yield* tempPath("other", "supabase"), { recursive: true });
      yield* writeTempFile("app/supabase/config.toml", '[edge_runtime.secrets]\nPARENT = "x"\n');
      yield* writeTempFile("other/supabase/config.toml", '[edge_runtime.secrets]\nLEAK = "cwd"\n');
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("SecretsNoArgumentsError");
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("interpolates env(VAR) in config.toml secrets when the env var is defined", () => {
    const { layer, api } = setup({ env: { MY_DB_URL: "postgres://x" } });
    return Effect.gen(function* () {
      yield* writeConfig(
        `[edge_runtime.secrets]
DB_URL = "env(MY_DB_URL)"
`,
      );
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: [],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "DB_URL", value: "postgres://x" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("skips secrets whose env() reference cannot be resolved", () => {
    const { layer, api } = setup({ env: { MY_DB_URL: "postgres://x" } });
    return Effect.gen(function* () {
      yield* writeConfig(
        `[edge_runtime.secrets]
RESOLVED = "env(MY_DB_URL)"
UNRESOLVED = "env(NOT_SET_ANYWHERE)"
LITERAL = "plain-value"
`,
      );
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: [],
      });
      const body = yield* decodePostBody(api.requests[0]?.body);
      expect(body).toEqual(
        expect.arrayContaining([
          { name: "RESOLVED", value: "postgres://x" },
          { name: "LITERAL", value: "plain-value" },
        ]),
      );
      expect(body.find((entry) => entry.name === "UNRESOLVED")).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "skips an empty [edge_runtime.secrets] value instead of overwriting a remote secret",
    () => {
      // An empty `EMPTY = ""` value in config.toml is never sent, which prevents it from
      // silently overwriting a same-named remote secret with an empty string.
      const { layer, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
EMPTY = ""
NON_EMPTY = "config-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "NON_EMPTY", value: "config-value" }]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not crash when config.toml has env(NUMERIC_PORT) on an unrelated numeric field (CLI-1489 regression guard)",
    () => {
      const { layer, api } = setup({ env: { SUPABASE_ANALYTICS_PORT: "54327" } });
      return Effect.gen(function* () {
        yield* writeConfig(
          `[analytics]
port = "env(SUPABASE_ANALYTICS_PORT)"

[edge_runtime.secrets]
FOO = "literal-foo"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "literal-foo" }]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("skips SUPABASE_-prefixed entries with a stderr warning", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar", "SUPABASE_BAD=x"],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
      expect(out.stderrText).toContain(
        "Env name cannot start with SUPABASE_, skipping: SUPABASE_BAD",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "fails with SecretsNoArgumentsError when args and env-file produce zero non-SUPABASE_ entries",
    () => {
      const { layer, api } = setup();
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          secretsSet({
            remote: Option.none(),
            projectRef: Option.none(),
            envFile: Option.none(),
            secrets: ["SUPABASE_ONLY=x"],
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SecretsNoArgumentsError");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails with InvalidSecretPairError when an arg has no `=`", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["NOTAPAIR"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("InvalidSecretPairError");
        expect(causeText).toContain("Invalid secret pair: NOTAPAIR");
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with SecretsEnvFileOpenError when env-file does not exist", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.some("does-not-exist.env"),
          secrets: [],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("SecretsEnvFileOpenError");
        expect(causeText).toContain("failed to open env file");
        expect(classifyCliCauseActionability(exit.cause)).toMatchObject({
          error_category: "invalid_input",
          suggestion_type: "provide_flags",
          error_fingerprint: "tag:SecretsEnvFileOpenError:not_found",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("classifies an unreadable env file as a permission failure", () => {
    const { layer: baseLayer, api } = setup();
    const layer = Layer.mergeAll(baseLayer, permissionDeniedReadLayer("private.env"));
    return Effect.gen(function* () {
      const envPath = yield* tempPath("private.env");
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.some(envPath),
          secrets: [],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(classifyCliCauseActionability(exit.cause)).toMatchObject({
          error_kind: "user_actionable",
          error_category: "permission",
          suggestion_type: "none",
          error_fingerprint: "tag:SecretsEnvFileOpenError:filesystem",
        });
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "tolerates a malformed config.toml, logs it to the debug logger, and still sets CLI-arg secrets",
    () => {
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig("this is not valid = = toml [[[\n");
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(api.requests).toHaveLength(1);
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain(
          `failed to parse ${tempRoot.current}/supabase/config.toml`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("recovers [edge_runtime.secrets] when an unrelated field fails schema decode", () => {
    // Valid TOML throughout, but `analytics.port` has the wrong type. The CLI's established
    // per-field decode tolerance means an unrelated type error doesn't stop
    // `edge_runtime.secrets` from being read; Effect Schema's `decodeUnknownSync` is atomic
    // and would otherwise discard the whole document, silently dropping `FROM_CONFIG` too.
    const { layer, api, debugLogger } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(
        `[edge_runtime.secrets]
FROM_CONFIG = "config-value"

[analytics]
port = "not-a-number"
`,
      );
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: [],
      });
      expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "config-value" }]);
      expect(debugLogger.messages).toHaveLength(1);
      expect(debugLogger.messages[0]).toContain(
        `failed to parse ${tempRoot.current}/supabase/config.toml`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "recovers [edge_runtime.secrets] when a sibling field in the same edge_runtime table fails schema decode",
    () => {
      // Valid TOML throughout, but `edge_runtime.inspector_port` (a sibling of `secrets` in
      // the same table, not an unrelated top-level table) has the wrong type. The recovery
      // must re-decode `secrets` on its own rather than the whole `edge_runtime` subtree, or
      // the sibling error would take `FROM_CONFIG` down with it.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime]
inspector_port = "not-a-number"

[edge_runtime.secrets]
FROM_CONFIG = "config-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "config-value" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain(
          `failed to parse ${tempRoot.current}/supabase/config.toml`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "tolerates a malformed supabase/.env, logs it to the debug logger, and still sets CLI-arg secrets",
    () => {
      // The resolved config load resolves `env(VAR)` references against `.env`/`.env.local` before
      // schema decode, so a malformed dotenv line fails with `CliProjectEnvParseError` rather
      // than `CliConfigParseError`, and this must not abort the command either. `.env` is only
      // read once a config.toml/.json is found, so one must exist here too.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "config-value"
`,
        );
        yield* writeSupabaseDotEnv("THIS IS NOT A VALID DOTENV LINE\n");
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(api.requests).toHaveLength(1);
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain("failed to parse");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "recovers valid [edge_runtime.secrets] entries when a sibling entry in the same map fails schema decode",
    () => {
      // `GOOD` is a valid secret value; `BAD` is a non-string TOML value for a field whose
      // schema expects a string-like secret. The recovery decodes each `edge_runtime.secrets`
      // entry independently, so `GOOD` still lands even with `BAD` present — Effect Schema's
      // `decodeUnknownSync` is atomic per record and would otherwise discard `GOOD` too.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
GOOD = "config-value"
BAD = 123
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "GOOD", value: "config-value" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain(
          `failed to parse ${tempRoot.current}/supabase/config.toml`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "skips an empty recovered [edge_runtime.secrets] entry alongside an unrelated schema error",
    () => {
      // Same empty-value skip as the happy path, exercised through the recovery path instead:
      // `EMPTY` decodes fine on its own, so it must be dropped downstream in the same merge
      // loop the happy path uses, not resurrected as a false "recoverable" entry.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
EMPTY = ""
GOOD = "config-value"

[analytics]
port = "not-a-number"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "GOOD", value: "config-value" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain(
          `failed to parse ${tempRoot.current}/supabase/config.toml`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not fabricate a secret named 0 when [edge_runtime.secrets] is an array", () => {
    // `edge_runtime.secrets` as an array (instead of a table) is not recoverable: the whole
    // field is left empty rather than being misread as `{ "0": "actual-secret" }` via
    // `Object.entries`.
    const { layer, api, debugLogger } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(
        `[analytics]
port = "not-a-number"

[edge_runtime]
secrets = ["actual-secret"]
`,
      );
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar"],
      });
      const body = yield* decodePostBody(api.requests[0]?.body);
      expect(body).toEqual([{ name: "FOO", value: "bar" }]);
      expect(body.find((entry) => entry.name === "0")).toBeUndefined();
      expect(debugLogger.messages).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "recovers the selected remote's [edge_runtime.secrets] override, not the base, on schema-decode error",
    () => {
      // `analytics.port` triggers the recovery path. `remotes.staging.project_id` matches the
      // resolved ref, so the remote override is merged before the tolerant decode — the
      // recovered secret must reflect the remote's override value, not the base document's.
      const { layer, out, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "base-value"

[analytics]
port = "not-a-number"

[remotes.staging]
project_id = "${VALID_REF}"

[remotes.staging.edge_runtime.secrets]
FROM_CONFIG = "remote-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "remote-value" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain(
          `failed to parse ${tempRoot.current}/supabase/config.toml`,
        );
        // The override notice is owed here too, even though the decode that follows fails
        // and recovers.
        expect(out.stderrText).toContain("Loading config override: [remotes.staging]\n");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "prints the remote override notice to stderr when [remotes.*] matches the resolved ref",
    () => {
      // No decode error here — the plain success path. The override notice still prints
      // unconditionally whenever a `[remotes.*]` block's `project_id` matches the resolved
      // ref. `mockCommandSettings` defaults that ref to `VALID_REF`.
      const { layer, out, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "base-value"

[remotes.staging]
project_id = "${VALID_REF}"

[remotes.staging.edge_runtime.secrets]
FROM_CONFIG = "remote-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "remote-value" }]);
        expect(out.stderrText).toContain("Loading config override: [remotes.staging]\n");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "selects the [remotes.*] block named by SUPABASE_REMOTES_<NAME>_PROJECT_ID and uses its secrets",
    () => {
      const { layer, out, api } = setup({
        env: { SUPABASE_REMOTES_STAGING_PROJECT_ID: VALID_REF },
      });
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "base-value"

[remotes.staging]
project_id = "aaaaaaaaaaaaaaaaaaaa"

[remotes.staging.edge_runtime.secrets]
FROM_CONFIG = "remote-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "remote-value" }]);
        expect(out.stderrText).toContain("Loading config override: [remotes.staging]\n");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not print a remote override notice when no [remotes.*] block matches the resolved ref",
    () => {
      const { layer, out, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "config-value"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: [],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FROM_CONFIG", value: "config-value" }]);
        expect(out.stderrText).not.toContain("Loading config override");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "tolerates two [remotes.*] blocks sharing the target project_id, logs it, and still sets CLI-arg secrets",
    () => {
      // Swallowed non-fatally like every other load error here. There's no parsed document to
      // recover a subtree from, so config-sourced secrets are dropped entirely — only
      // CLI-arg secrets survive.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "config-value"

[remotes.a]
project_id = "dupe-project-id"

[remotes.b]
project_id = "dupe-project-id"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain("duplicate project_id for [remotes.");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "tolerates a [remotes.*] block with a malformed project_id and still sets CLI-arg secrets",
    () => {
      // Swallowed non-fatally like every other load error here. There's no parsed document to
      // recover a subtree from, so config-sourced secrets are dropped entirely — only
      // CLI-arg secrets survive.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
FROM_CONFIG = "config-value"

[remotes.a]
project_id = "not-a-valid-ref"
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).toContain("Invalid config for remotes.a.project_id");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not echo a literal secret value from config.toml into the debug log on a syntax error",
    () => {
      // `smol-toml`'s `TomlError` embeds a source codeblock (the offending line ±1)
      // in its message; the planted secret sits directly above the syntax error so
      // it would land inside that codeblock if the handler logged the raw message.
      const { layer, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          [
            "[edge_runtime.secrets]",
            'PLANTED_SECRET = "sk_live_TOTALLY_REAL_SECRET_VALUE"',
            "BROKEN = = invalid[[[",
          ].join("\n"),
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).not.toContain("PLANTED_SECRET");
        expect(debugLogger.messages[0]).not.toContain("sk_live_TOTALLY_REAL_SECRET_VALUE");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not echo a literal secret value from config.toml into the debug log on a schema-decode error",
    () => {
      // Unlike the syntax-error case above, a schema-decode failure has no separator to
      // truncate: the rejected value appears inline on one line. The bad entry sits inside
      // `[edge_runtime.secrets]` itself, so this also exercises the per-entry recovery path —
      // `PLANTED_SECRET` is dropped, but the CLI-arg secret still goes through.
      const { layer, api, debugLogger } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[edge_runtime.secrets]
PLANTED_SECRET = ["sk_live_TOTALLY_REAL_SECRET_VALUE"]
`,
        );
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        expect(api.requests[0]?.body).toEqual([{ name: "FOO", value: "bar" }]);
        expect(debugLogger.messages).toHaveLength(1);
        expect(debugLogger.messages[0]).not.toContain("PLANTED_SECRET");
        expect(debugLogger.messages[0]).not.toContain("sk_live_TOTALLY_REAL_SECRET_VALUE");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "still fails with SecretsNoArgumentsError when a malformed config leaves zero secret sources",
    () => {
      const { layer, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig("this is not valid = = toml [[[\n");
        const exit = yield* Effect.exit(
          secretsSet({
            remote: Option.none(),
            projectRef: Option.none(),
            envFile: Option.none(),
            secrets: [],
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SecretsNoArgumentsError");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails with CliConfigRemovedKeyError naming [local_smtp] and sends no request when config.toml uses [inbucket]",
    () => {
      const { layer, out, api } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          `[inbucket]
enabled = true

[edge_runtime.secrets]
FROM_CONFIG = "config-value"
`,
        );
        const message = yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        }).pipe(
          Effect.catchTag("CliConfigRemovedKeyError", (error) => Effect.succeed(error.message)),
        );
        expect(message).toBe(
          `inbucket in ${tempRoot.current}/supabase/config.toml is no longer supported. Use local_smtp instead.`,
        );
        expect(api.requests).toHaveLength(0);
        expect(out.stdoutText).not.toContain("Finished supabase secrets set.");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails with SecretsSetNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("SecretsSetNetworkError");
        expect(causeText).toContain("failed to set secrets");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with SecretsSetUnexpectedStatusError on HTTP 500", () => {
    const { layer } = setup({ status: 500 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("SecretsSetUnexpectedStatusError");
        expect(causeText).toContain("Unexpected error setting project secrets");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes the project ref, count and completion message for --output-format=json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* secretsSet({
        remote: Option.none(),
        projectRef: Option.none(),
        envFile: Option.none(),
        secrets: ["FOO=bar", "BAZ=qux"],
      });
      expect(JSON.parse(out.stdoutText)).toEqual({
        project_ref: VALID_REF,
        count: 2,
        message: "Finished supabase secrets set.",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "text mode prints `Finished supabase secrets set.\\n` regardless of --output value",
    () => {
      const { layer, out } = setup({ outputFlag: "json" });
      return Effect.gen(function* () {
        yield* secretsSet({
          remote: Option.none(),
          projectRef: Option.none(),
          envFile: Option.none(),
          secrets: ["FOO=bar"],
        });
        // `--output` doesn't affect `set`; the text-mode message lands regardless.
        expect(out.stdoutText).toBe("Finished supabase secrets set.\n");
      }).pipe(Effect.provide(layer));
    },
  );
});

describeHostedTargetSelection("secrets set", {
  operands: ["FOO=bar"],
  respond: (request) => Effect.succeed(jsonResponse(request, 201, null)),
  run: (flags) =>
    secretsSet({ ...flags, envFile: Option.none(), secrets: ["FOO=bar"] }).pipe(
      Effect.provide(Layer.mergeAll(cliConfigValuesTestLayer, mockDebugLoggerTracked().layer)),
    ),
});

describeHostedConsent("secrets set", {
  api: { response: { status: 201, body: null } },
  invoke: () => ({
    run: secretsSet({
      remote: Option.none(),
      projectRef: Option.none(),
      envFile: Option.none(),
      secrets: ["FOO=bar"],
    }).pipe(
      Effect.provide(Layer.mergeAll(cliConfigValuesTestLayer, mockDebugLoggerTracked().layer)),
    ),
  }),
});
