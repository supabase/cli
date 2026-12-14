import { describe, expect, it } from "@effect/vitest";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import {
  Cause,
  Console,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Schema,
  Sink,
  Stream,
} from "effect";
import { CliOutput, Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import {
  fakeConsole,
  mockTelemetryRuntime,
  mockAnalytics,
  mockOutput,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
  processEnvLayer,
} from "../../../../tests/helpers/mocks.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import {
  buildTestRuntime,
  mockCommandSettings,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withConfigEnv,
  withEmptyConfigEnv,
} from "../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { DebugLogger } from "../../../shared/output/debug-logger.service.ts";
import { GLOBAL_FLAGS, YesFlag } from "../../../command-internal/global-flags.ts";
import { textCliOutputFormatter } from "../../../shared/output/text-formatter.ts";
import { processControlLayer } from "../../../shared/runtime/process-control.layer.ts";
import { TelemetryRuntime } from "../../../shared/telemetry/runtime.service.ts";
import { makeTelemetryIdentity } from "../../../shared/telemetry/identity.ts";
import { genSigningKeyCommand } from "./signing-key.command.ts";
import { genSigningKey } from "./signing-key.handler.ts";
import { GenSigningKeyReadError, GenSigningKeyWriteError } from "./signing-key.errors.ts";
import { DEFAULT_SIGNING_KEY } from "../../../command-internal/local-jwt.ts";
import { DbConfigLoadError } from "../../../command-internal/db-config.errors.ts";

const tempRoot = useTempWorkdir("supabase-gen-signing-key-int-");

const storedSigningKeyJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const storedSigningKeysJson = Schema.fromJsonString(
  Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
);

interface SetupOptions {
  readonly format?: "text" | "json" | "stream-json";
  readonly stdinIsTty?: boolean;
  readonly yes?: boolean;
  readonly promptConfirmResponses?: ReadonlyArray<boolean>;
  readonly trackTelemetry?: boolean;
  // Exit code for the mocked `git check-ignore` subprocess: `0` means ignored.
  readonly gitCheckIgnoreExitCode?: number;
  // Piped (non-TTY) stdin answer for the overwrite prompt.
  readonly pipedAnswer?: string;
  // Raw argv for `resolveYes`'s explicit `--yes=false` detection.
  readonly cliArgs?: ReadonlyArray<string>;
}

function mockGitCheckIgnore(exitCode: number) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.sync(() =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited" as const,
            code: ChildProcessSpawner.ExitCode(exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  );
}

function setup(options: SetupOptions = {}) {
  const out = mockOutput({
    format: options.format ?? "text",
    interactive: options.stdinIsTty ?? false,
    promptConfirmResponses: options.promptConfirmResponses,
  });
  const api = mockCommandPlatformApi();
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: Option.none(),
  });
  const tty = mockTty({
    stdinIsTty: options.stdinIsTty ?? false,
    stdoutIsTty: options.stdinIsTty ?? false,
  });
  const telemetry = options.trackTelemetry ? mockTelemetryStateTracked() : undefined;
  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    buildTestRuntime({ out, api, cliSettings, tty, telemetry: telemetry?.layer }),
    Layer.succeed(YesFlag, options.yes ?? false),
    Layer.succeed(CliArgs, { args: options.cliArgs ?? [] }),
    mockStdin(options.stdinIsTty ?? false, options.pipedAnswer),
    Layer.succeed(DebugLogger, {
      debug: () => Effect.void,
      http: () => Effect.void,
    }),
    // Listed after buildTestRuntime so it overrides the real spawner from NodeServices.
    mockGitCheckIgnore(options.gitCheckIgnoreExitCode ?? 1),
  );
  return { layer, out, telemetry, api };
}

const writeConfig = Effect.fnUntraced(function* (contents: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
  yield* fs.writeFileString(path.join(tempRoot.current, "supabase", "config.toml"), contents);
});

const writeJsonConfig = Effect.fnUntraced(function* (contents: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
  yield* fs.writeFileString(path.join(tempRoot.current, "supabase", "config.json"), contents);
});

// `findGitRoot` needs a real `.git` entry; `git check-ignore` itself is mocked separately.
const initGitDir = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(tempRoot.current, ".git"), { recursive: true });
});

const writeSigningKeys = Effect.fnUntraced(function* (contents: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(tempRoot.current, "supabase", "signing_keys.json"), contents);
});

const readSigningKeysFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const saved = yield* fs.readFileString(filePath);
  return yield* Schema.decodeEffect(storedSigningKeysJson)(saved);
});

const readSigningKeys = Effect.fnUntraced(function* () {
  const path = yield* Path.Path;
  return yield* readSigningKeysFile(path.join(tempRoot.current, "supabase", "signing_keys.json"));
});

const readSigningKeysText = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(tempRoot.current, "supabase", "signing_keys.json"));
});

function expectedEs256FileEntry(key: Readonly<Record<string, unknown>> | undefined): string {
  return [
    "  {",
    '    "kty": "EC",',
    `    "kid": "${String(key?.["kid"])}",`,
    '    "use": "sig",',
    '    "key_ops": [',
    '      "sign",',
    '      "verify"',
    "    ],",
    '    "alg": "ES256",',
    '    "ext": true,',
    `    "d": "${String(key?.["d"])}",`,
    '    "crv": "P-256",',
    `    "x": "${String(key?.["x"])}",`,
    `    "y": "${String(key?.["y"])}"`,
    "  }",
  ].join("\n");
}

function expectedRs256FileEntry(key: Readonly<Record<string, unknown>> | undefined): string {
  return [
    "  {",
    '    "kty": "RSA",',
    `    "kid": "${String(key?.["kid"])}",`,
    '    "use": "sig",',
    '    "key_ops": [',
    '      "sign",',
    '      "verify"',
    "    ],",
    '    "alg": "RS256",',
    '    "ext": true,',
    `    "n": "${String(key?.["n"])}",`,
    `    "e": "${String(key?.["e"])}",`,
    `    "d": "${String(key?.["d"])}",`,
    `    "p": "${String(key?.["p"])}",`,
    `    "q": "${String(key?.["q"])}",`,
    `    "dp": "${String(key?.["dp"])}",`,
    `    "dq": "${String(key?.["dq"])}",`,
    `    "qi": "${String(key?.["qi"])}"`,
    "  }",
  ].join("\n");
}

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([
    Command.make("gen").pipe(Command.withSubcommands([genSigningKeyCommand])),
  ]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

describe("gen signing-key integration", () => {
  it.effect("shows each supported algorithm in a separate help paragraph", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      yield* Command.runWith(testRoot, { version: "test" })(["gen", "signing-key", "--help"]).pipe(
        Effect.provide([
          setup().layer,
          processControlLayer,
          mockTelemetryRuntime(),
          CliOutput.layer(textCliOutputFormatter(undefined, {})),
        ]),
        Effect.provideService(Console.Console, console),
      );
      expect(Bun.stripANSI(calls.join("\n"))).toContain(
        "Supported algorithms:\n\n  ES256 - ECDSA with P-256 curve and SHA-256 (recommended)\n\n  RS256 - RSA with SHA-256",
      );
    }),
  );

  it.effect("prints a generated key to stdout when no signing_keys_path is configured", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* genSigningKey({ algorithm: "ES256", append: false });
      assertPermissionDrift({
        command: "gen signing-key",
        activeFlags: { algorithm: true },
        requests: api.requests,
        exact: true,
      });

      const parsed = yield* Schema.decodeEffect(storedSigningKeyJson)(out.stdoutText);
      expect(parsed.alg).toBe("ES256");
      expect(parsed.kty).toBe("EC");
      expect(typeof parsed.kid).toBe("string");
      expect(out.stderrText).toContain("To enable JWT signing keys in your local project:");
      expect(out.stderrText).toContain(
        `2. Run supabase gen signing-key --algorithm ES256 --append to create ${path.join("supabase", "signing_keys.json")}`,
      );
      expect(out.stderrText).toContain(
        "To save this key by hand instead, wrap it in [ ] in that file.",
      );
      expect(out.stderrText.endsWith("\n\n")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints a complete RS256 JWK to stdout when no signing_keys_path is configured", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* genSigningKey({ algorithm: "RS256", append: false });

      const parsed = yield* Schema.decodeEffect(storedSigningKeyJson)(out.stdoutText);
      expect(parsed.kty).toBe("RSA");
      expect(parsed.alg).toBe("RS256");
      expect(parsed.use).toBe("sig");
      for (const field of ["n", "e", "d", "p", "q", "dp", "dq", "qi"]) {
        expect(typeof parsed[field]).toBe("string");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints the generated key to stdout as compact JSON in a fixed field order", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* genSigningKey({ algorithm: "ES256", append: false });

      const parsed = yield* Schema.decodeEffect(storedSigningKeyJson)(out.stdoutText);
      expect(out.stdoutText).toBe(
        `{"kty":"EC","kid":"${String(parsed["kid"])}","use":"sig","key_ops":["sign","verify"],"alg":"ES256","ext":true,"d":"${String(parsed["d"])}","crv":"P-256","x":"${String(parsed["x"])}","y":"${String(parsed["y"])}"}\n`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs through the command wiring without missing runtime services", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const out = mockOutput({ format: "text", interactive: false });
      const analytics = mockAnalytics();
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        processControlLayer,
        CliOutput.layer(textCliOutputFormatter()),
        out.layer,
        analytics.layer,
        processEnvLayer({ SUPABASE_HOME: tempRoot.current }),
        mockRuntimeInfo({ cwd: tempRoot.current, homeDir: tempRoot.current }),
        mockTty({ stdinIsTty: false, stdoutIsTty: false }),
        Layer.succeed(CliArgs, { args: [] }),
        mockStdin(false),
        Layer.succeed(
          TelemetryRuntime,
          TelemetryRuntime.of({
            configDir: path.join(tempRoot.current, ".supabase"),
            consent: "granted",
            deviceId: "test-device-id",
            sessionId: "test-session-id",
            identity: makeTelemetryIdentity(undefined),
            isFirstRun: false,
            isTty: false,
            isCi: false,
            os: "linux",
            arch: "x64",
            cliVersion: "0.1.0",
          }),
        ),
      );

      yield* Effect.gen(function* () {
        yield* Command.runWith(testRoot, { version: "0.0.0-test" })([
          "gen",
          "signing-key",
          "--workdir",
          tempRoot.current,
        ]);

        const parsed = yield* Schema.decodeEffect(storedSigningKeyJson)(out.stdoutText);
        expect(parsed.alg).toBe("ES256");
        expect(out.stderrText).toContain("To enable JWT signing keys in your local project:");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "names config.json and shows a JSON snippet in the local setup hint when it is the config file",
    () => {
      const { layer, out } = setup();
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeJsonConfig("{}\n");
        yield* genSigningKey({ algorithm: "ES256", append: false });

        expect(out.stderrText).toContain(path.join("supabase", "config.json"));
        expect(out.stderrText).toContain(
          '{ "auth": { "signing_keys_path": "./signing_keys.json" } }',
        );
        expect(out.stderrText).not.toContain("config.toml");
        expect(out.stderrText).not.toContain("[auth]");
        expect(out.stderrText).not.toContain(tempRoot.current);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "names config.toml and shows a TOML snippet in the local setup hint without a config file",
    () => {
      const { layer, out } = setup();
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* genSigningKey({ algorithm: "ES256", append: false });

        expect(out.stderrText).toContain(path.join("supabase", "config.toml"));
        expect(out.stderrText).toContain('[auth]\nsigning_keys_path = "./signing_keys.json"');
        expect(out.stderrText).not.toContain("config.json");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "overwrites the configured signing keys file and defaults to yes on non-tty when stdin has no piped answer",
    () => {
      const { layer, out } = setup({ stdinIsTty: false });
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys("[]\n");

        yield* genSigningKey({ algorithm: "RS256", append: false });

        const parsed = yield* readSigningKeys();
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.alg).toBe("RS256");
        expect(out.stderrText).toContain("Do you want to overwrite the existing");
        expect(out.stderrText).toContain("JWT signing key appended to: ");
        expect(out.stderrText).toContain(path.join("supabase", "signing_keys.json"));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "reads signing_keys_path from SUPABASE_AUTH_SIGNING_KEYS_PATH over the config file",
    () => {
      const { layer, out } = setup({ stdinIsTty: false });
      return withConfigEnv(
        { SUPABASE_AUTH_SIGNING_KEYS_PATH: "./signing_keys.json" },
        Effect.gen(function* () {
          yield* writeConfig('[auth]\nsigning_keys_path = "./unused.json"\n');
          yield* writeSigningKeys("[]\n");

          yield* genSigningKey({ algorithm: "ES256", append: false });

          expect(yield* readSigningKeys()).toHaveLength(1);
          expect(out.stderrText).toContain("JWT signing key appended to: ");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("cancels the overwrite when a piped non-tty answer of 'n' is read", () => {
    const { layer, out } = setup({ stdinIsTty: false, pipedAnswer: "n" });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("GenSigningKeyCancelledError");
        expect(dump).toContain("context canceled");
      }

      expect(yield* readSigningKeys()).toEqual([]);
      expect(out.stderrText).toContain("[Y/n] n\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("overwrites when a piped non-tty answer of 'y' is read", () => {
    const { layer, out } = setup({ stdinIsTty: false, pipedAnswer: "y" });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      const parsed = yield* readSigningKeys();
      expect(parsed).toHaveLength(1);
      expect(out.stderrText).toContain("Do you want to overwrite the existing");
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes an explicit default-yes prompt for interactive overwrite", () => {
    const { layer, out } = setup({ stdinIsTty: true });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      expect(out.promptConfirmCalls).toHaveLength(1);
      expect(out.promptConfirmCalls[0]?.opts?.defaultValue).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("appends a new key when --append is set", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys('[{"kty":"EC","x":"existing-x"}]\n');

      yield* genSigningKey({ algorithm: "ES256", append: true });

      const parsed = yield* readSigningKeys();
      expect(parsed).toHaveLength(2);
      expect(parsed[0]?.x).toBe("existing-x");
      expect(parsed[1]?.alg).toBe("ES256");
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes the overwritten signing keys file as two-space indented JSON", () => {
    const { layer, out } = setup({ yes: true });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "RS256", append: false });

      const parsed = yield* readSigningKeys();
      expect(yield* readSigningKeysText()).toBe(
        `${["[", expectedRs256FileEntry(parsed[0]), "]"].join("\n")}\n`,
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps non-standard fields of existing keys when appending", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys(
        '[{"kty":"EC","kid":"existing-key","x":"existing-x","x_custom":{"nested":[1,"two",null,true]}}]\n',
      );

      yield* genSigningKey({ algorithm: "ES256", append: true });

      const parsed = yield* readSigningKeys();
      const seededEntry = [
        "  {",
        '    "kty": "EC",',
        '    "kid": "existing-key",',
        '    "x": "existing-x",',
        '    "x_custom": {',
        '      "nested": [',
        "        1,",
        '        "two",',
        "        null,",
        "        true",
        "      ]",
        "    }",
        "  },",
      ].join("\n");
      expect(yield* readSigningKeysText()).toBe(
        `${["[", seededEntry, expectedEs256FileEntry(parsed[1]), "]"].join("\n")}\n`,
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not fail on a malformed signing keys file when [auth] enabled is false", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nenabled = false\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("not valid json {\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: true }));
      expect(Exit.isFailure(exit)).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "appends to (and overwrites with) the built-in default key, ignoring the real file content, when [auth] enabled is false",
    () => {
      const { layer } = setup();
      return Effect.gen(function* () {
        yield* writeConfig('[auth]\nenabled = false\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys('[{"kty":"EC","kid":"existing-key","x":"existing-x"}]\n');

        yield* genSigningKey({ algorithm: "ES256", append: true });

        const parsed = yield* readSigningKeys();
        expect(parsed).toHaveLength(2);
        expect(parsed[0]?.kid).toBe(DEFAULT_SIGNING_KEY.kid);
        expect(parsed.some((key) => key["kid"] === "existing-key")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails when the configured signing keys file is not a JSON array of objects", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[1]\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("GenSigningKeyDecodeError");
        expect(dump).toContain("failed to decode signing keys");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with a config parse error when config.toml is malformed", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig("not valid toml ][");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("GenSigningKeyConfigParseError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the configured signing keys file is not a JSON array at all", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("{}\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("GenSigningKeyDecodeError");
        expect(dump).toContain("expected a JSON array");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves and displays an absolute signing_keys_path as configured", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const absoluteKeysPath = path.join(tempRoot.current, "supabase", "absolute_keys.json");
      const quotedKeysPath = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(
        absoluteKeysPath,
      );
      yield* writeConfig(`[auth]\nsigning_keys_path = ${quotedKeysPath}\n`);
      yield* fs.writeFileString(absoluteKeysPath, "[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      const parsed = yield* readSigningKeysFile(absoluteKeysPath);
      expect(parsed).toHaveLength(1);
      expect(out.stderrText).toContain(absoluteKeysPath);
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves env() config references from the injected SUPABASE_ENV's dotenv set", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const supabaseDir = path.join(tempRoot.current, "supabase");
      yield* writeConfig('[auth]\nsigning_keys_path = "env(KEYS_PATH)"\n');
      yield* fs.writeFileString(
        path.join(supabaseDir, ".env.local"),
        "KEYS_PATH=./from-env-local.json\n",
      );
      yield* fs.writeFileString(path.join(supabaseDir, ".env"), "KEYS_PATH=./from-env.json\n");
      yield* fs.writeFileString(path.join(supabaseDir, "from-env-local.json"), "[]\n");
      yield* fs.writeFileString(path.join(supabaseDir, "from-env.json"), "[]\n");

      yield* withConfigEnv(
        { SUPABASE_ENV: "test" },
        genSigningKey({ algorithm: "ES256", append: false }),
      );

      expect(out.stderrText).toContain(path.join("supabase", "from-env.json"));
      expect(yield* readSigningKeysFile(path.join(supabaseDir, "from-env.json"))).toHaveLength(1);
      expect(
        yield* readSigningKeysFile(path.join(supabaseDir, "from-env-local.json")),
      ).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("creates the parent directory of a nested keys path", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeConfig('[auth]\nsigning_keys_path = "./keys/signing_keys.json"\n');

      yield* genSigningKey({ algorithm: "ES256", append: true });

      expect(
        yield* readSigningKeysFile(
          path.join(tempRoot.current, "supabase", "keys", "signing_keys.json"),
        ),
      ).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the read error and creates no file for an unresolved env() path", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeConfig('[auth]\nsigning_keys_path = "env(CLI_3471_UNSET_KEYS_PATH)"\n');

      const error = yield* Effect.flip(genSigningKey({ algorithm: "ES256", append: true }));

      expect(error).toBeInstanceOf(GenSigningKeyReadError);
      expect(yield* fs.readDirectory(path.join(tempRoot.current, "supabase"))).toEqual([
        "config.toml",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves no keys file behind when the first write fails", () => {
    const { layer } = setup();
    const failingWrite = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) =>
        FileSystem.make({
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data.subarray(0, 4), options).pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "writeFile",
                    description: "no space left on device",
                  }),
                ),
              ),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');

      const error = yield* Effect.flip(
        genSigningKey({ algorithm: "ES256", append: true }).pipe(Effect.provide(failingWrite)),
      );

      expect(error).toBeInstanceOf(GenSigningKeyWriteError);
      expect(yield* fs.readDirectory(path.join(tempRoot.current, "supabase"))).toEqual([
        "config.toml",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.skipIf(process.platform === "win32")(
    "never creates the keys file through a dangling symlink",
    () => {
      const { layer } = setup();
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = path.join(tempRoot.current, "elsewhere.json");
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        const keysPath = path.join(tempRoot.current, "supabase", "signing_keys.json");
        yield* fs.symlink(target, keysPath);

        const error = yield* Effect.flip(genSigningKey({ algorithm: "ES256", append: true }));

        expect(error).toBeInstanceOf(GenSigningKeyWriteError);
        expect(error.message).toContain("rerun this command with --append to add a new key to it");
        expect(error.message).toContain("point signing_keys_path at an unused path");
        expect(yield* fs.exists(target)).toBe(false);
        expect(yield* fs.readLink(keysPath)).toBe(target);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "ignores an unparseable supabase/.env.local when the injected SUPABASE_ENV is test",
    () => {
      const { layer } = setup();
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys("[]\n");
        yield* fs.writeFileString(
          path.join(tempRoot.current, "supabase", ".env.local"),
          "!=broken\n",
        );

        yield* withConfigEnv(
          { SUPABASE_ENV: "test" },
          genSigningKey({ algorithm: "ES256", append: false }),
        );

        expect(yield* readSigningKeys()).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each([false, true])(
    "creates a missing configured signing keys file with append=%s",
    (append) => {
      const { layer, out } = setup({ stdinIsTty: true });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');

        yield* genSigningKey({ algorithm: "ES256", append });

        expect(yield* readSigningKeys()).toEqual([
          expect.objectContaining({ alg: "ES256", d: expect.any(String) }),
        ]);
        expect(out.promptConfirmCalls).toHaveLength(0);
        if (process.platform !== "win32") {
          const info = yield* fs.stat(path.join(tempRoot.current, "supabase", "signing_keys.json"));
          expect(info.mode & 0o777).toBe(0o600);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails with a read error when the configured signing keys path is a directory", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* fs.makeDirectory(path.join(tempRoot.current, "supabase", "signing_keys.json"));

      const error = yield* Effect.flip(genSigningKey({ algorithm: "ES256", append: true }));
      expect(error).toBeInstanceOf(GenSigningKeyReadError);
      expect(error.message).toContain("failed to read signing keys");
    }).pipe(Effect.provide(layer));
  });

  it.effect("returns context canceled when a TTY user declines overwrite", () => {
    const { layer } = setup({ stdinIsTty: true, promptConfirmResponses: [false] });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("GenSigningKeyCancelledError");
        expect(dump).toContain("context canceled");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("warns when the configured signing key path is not gitignored", () => {
    // git check-ignore exits non-zero when the path is NOT ignored.
    const { layer, out } = setup({ gitCheckIgnoreExitCode: 1 });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* initGitDir();
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      expect(out.stderrText).toContain(
        "Add your signing key path to .gitignore to prevent committing to version control.",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "does not warn when gitignore rules already ignore the configured signing key path",
    () => {
      // git check-ignore exits zero when the path IS ignored.
      const { layer, out } = setup({ gitCheckIgnoreExitCode: 0 });
      return Effect.gen(function* () {
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* initGitDir();
        yield* writeSigningKeys("[]\n");

        yield* genSigningKey({ algorithm: "ES256", append: false });

        expect(out.stderrText).not.toContain("IMPORTANT:");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("echoes [Y/n] y to stderr when --yes bypasses overwrite confirmation", () => {
    const { layer, out } = setup({ yes: true, stdinIsTty: true });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      expect(out.stderrText).toContain("[Y/n] y");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "declines the overwrite without prompting on a tty when --output-format is not text",
    () => {
      const { layer, out } = setup({ format: "json", stdinIsTty: true });
      return Effect.gen(function* () {
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys("[]\n");

        const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("GenSigningKeyCancelledError");
        }

        expect(yield* readSigningKeys()).toEqual([]);
        expect(out.promptConfirmCalls).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("honors a piped non-tty 'n' even when --output-format is json", () => {
    const { layer, out } = setup({ format: "json", stdinIsTty: false, pipedAnswer: "n" });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("GenSigningKeyCancelledError");
      }

      expect(yield* readSigningKeys()).toEqual([]);
      expect(out.promptConfirmCalls).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors a piped non-tty 'y' when --output-format is stream-json", () => {
    const { layer } = setup({ format: "stream-json", stdinIsTty: false, pipedAnswer: "y" });
    return Effect.gen(function* () {
      yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
      yield* writeSigningKeys("[]\n");

      yield* genSigningKey({ algorithm: "ES256", append: false });

      expect(yield* readSigningKeys()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors SUPABASE_YES and overwrites even when a piped 'n' is present", () => {
    const { layer } = setup({ stdinIsTty: false, pipedAnswer: "n" });
    return withConfigEnv(
      { SUPABASE_YES: "1" },
      Effect.gen(function* () {
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys("[]\n");

        yield* genSigningKey({ algorithm: "ES256", append: false });

        const parsed = yield* readSigningKeys();
        expect(parsed).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect(
    "auto-confirms from SUPABASE_YES in the project .env, even with a piped 'n' (CLI-1878)",
    () => {
      const { layer } = setup({ stdinIsTty: false, pipedAnswer: "n" });
      // Clears any shell SUPABASE_YES so this proves the project-.env source specifically.
      return withEmptyConfigEnv(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
          yield* writeSigningKeys("[]\n");
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", ".env"),
            "SUPABASE_YES=true\n",
          );

          yield* genSigningKey({ algorithm: "ES256", append: false });

          const parsed = yield* readSigningKeys();
          expect(parsed).toHaveLength(1);
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect("an explicit --yes=false overrides SUPABASE_YES and honors a piped 'n'", () => {
    const { layer } = setup({
      stdinIsTty: false,
      pipedAnswer: "n",
      cliArgs: ["gen", "signing-key", "--yes=false"],
    });
    return withConfigEnv(
      { SUPABASE_YES: "1" },
      Effect.gen(function* () {
        yield* writeConfig('[auth]\nsigning_keys_path = "./signing_keys.json"\n');
        yield* writeSigningKeys("[]\n");

        const exit = yield* Effect.exit(genSigningKey({ algorithm: "ES256", append: false }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("GenSigningKeyCancelledError");
        }

        expect(yield* readSigningKeys()).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("flushes telemetry state after the command finishes", () => {
    const { layer, telemetry } = setup({ trackTelemetry: true });
    return Effect.gen(function* () {
      yield* genSigningKey({ algorithm: "ES256", append: false });
      expect(telemetry?.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "flushes telemetry state even when the project .env is malformed (Codex review)",
    () => {
      const { layer, telemetry } = setup({ trackTelemetry: true });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(path.join(tempRoot.current, "supabase", ".env"), "!=broken\n");

        const error = yield* genSigningKey({ algorithm: "ES256", append: false }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(DbConfigLoadError);
        expect(error.message).toBe("failed to parse environment file: supabase/.env");
        expect(telemetry?.flushed).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );
});
