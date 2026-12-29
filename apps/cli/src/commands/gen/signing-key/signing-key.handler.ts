import { generateKeyPairSync, randomUUID } from "node:crypto";
import { styleText } from "node:util";
import { createCliConfigDocumentText } from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CommandSettings } from "../../../config/command-settings.service.ts";
import { emitSuccessTrailer } from "../../../shared/cli/success-trailer.ts";
import { findGitRootPath } from "../../../shared/git/git-root.ts";
import { DbConfigLoadError } from "../../../command-internal/db-config.errors.ts";
import { loadCliProjectEnvFiles } from "../../../shared/config/cli-config-env.ts";
import { DebugLogger } from "../../../shared/output/debug-logger.service.ts";
import { DEFAULT_SIGNING_KEY } from "../../../command-internal/local-jwt.ts";
import { promptYesNo } from "../../../command-internal/prompt-yes-no.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { resolveYesWithProjectEnv } from "../../../command-internal/global-flags.ts";
import { CONTEXT_CANCELED_MESSAGE } from "../../../shared/output/errors.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { Tty } from "../../../shared/runtime/tty.service.ts";
import { withChildTraceEnv, withProcessSpan } from "../../../shared/telemetry/spans.ts";
import {
  readSigningKeysFile,
  resolveSigningKeysConfigPaths,
  type StoredSigningKeyJwk,
} from "../gen.signing-keys-config.ts";
import type { GenSigningKeyFlags } from "./signing-key.command.ts";
import { escapeControlCharacters } from "../../../shared/output/escape-control-characters.ts";
import {
  GenSigningKeyCancelledError,
  GenSigningKeyConfigParseError,
  GenSigningKeyGenerateError,
  GenSigningKeyDecodeError,
  GenSigningKeyReadError,
  GenSigningKeyWriteError,
} from "./signing-key.errors.ts";

type SigningAlgorithm = "ES256" | "RS256";

interface SigningKeyJwk {
  readonly kty: "EC" | "RSA";
  readonly kid: string;
  readonly use: "sig";
  readonly key_ops: ReadonlyArray<"sign" | "verify">;
  readonly alg: SigningAlgorithm;
  readonly ext: true;
  readonly crv?: "P-256";
  readonly x?: string;
  readonly y?: string;
  readonly d: string;
  readonly n?: string;
  readonly e?: string;
  readonly p?: string;
  readonly q?: string;
  readonly dp?: string;
  readonly dq?: string;
  readonly qi?: string;
}

interface ResolvedSigningKeysConfig {
  readonly configFilePath: string;
  readonly configFormat: "toml" | "json";
  readonly configured: Option.Option<{
    actualPath: string;
    displayPath: string;
    existingKeys: Option.Option<ReadonlyArray<StoredSigningKeyJwk>>;
  }>;
}

const StoredSigningKeyJwkJson = Schema.Record(Schema.String, Schema.Unknown);
const signingKeyJson = Schema.fromJsonString(StoredSigningKeyJwkJson);
const signingKeysFileJson = Schema.fromJsonString(Schema.Array(StoredSigningKeyJwkJson), {
  space: 2,
});

function readStringField(
  value: Record<string, unknown>,
  field: string,
): Effect.Effect<string, GenSigningKeyGenerateError> {
  const candidate = value[field];
  return typeof candidate === "string"
    ? Effect.succeed(candidate)
    : Effect.fail(
        new GenSigningKeyGenerateError({
          message: `failed to generate signing key: missing jwk field ${field}`,
        }),
      );
}

function styleIfTty(
  enabled: boolean,
  format: Parameters<typeof styleText>[0],
  text: string,
): string {
  return enabled ? styleText(format, text) : text;
}

const generatePrivateKey = Effect.fn("GenSigningKey.generateKey")(function* (
  algorithm: SigningAlgorithm,
) {
  const keyId = randomUUID();

  if (algorithm === "RS256") {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
    const exported = privateKey.export({ format: "jwk" });
    if (!Predicate.isObject(exported)) {
      return yield* new GenSigningKeyGenerateError({
        message: "failed to generate signing key: rsa jwk export failed",
      });
    }
    return {
      kty: "RSA",
      kid: keyId,
      use: "sig",
      key_ops: ["sign", "verify"],
      alg: "RS256",
      ext: true,
      n: yield* readStringField(exported, "n"),
      e: yield* readStringField(exported, "e"),
      d: yield* readStringField(exported, "d"),
      p: yield* readStringField(exported, "p"),
      q: yield* readStringField(exported, "q"),
      dp: yield* readStringField(exported, "dp"),
      dq: yield* readStringField(exported, "dq"),
      qi: yield* readStringField(exported, "qi"),
    } satisfies SigningKeyJwk;
  }

  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = privateKey.export({ format: "jwk" });
  if (!Predicate.isObject(exported)) {
    return yield* new GenSigningKeyGenerateError({
      message: "failed to generate signing key: ec jwk export failed",
    });
  }
  return {
    kty: "EC",
    kid: keyId,
    use: "sig",
    key_ops: ["sign", "verify"],
    alg: "ES256",
    ext: true,
    d: yield* readStringField(exported, "d"),
    crv: "P-256",
    x: yield* readStringField(exported, "x"),
    y: yield* readStringField(exported, "y"),
  } satisfies SigningKeyJwk;
});

// Only reads the `signing_keys_path` file when auth is enabled; otherwise `--append` appends
// to (and an overwrite clobbers) the default single-key array instead of the file's real
// content. Surprising but established behavior — matches `gen bearer-jwt`'s own gate.
const loadSigningKeysConfig = Effect.fnUntraced(function* (cwd: string) {
  const paths = yield* resolveSigningKeysConfigPaths(
    cwd,
    (message) => new GenSigningKeyConfigParseError({ message }),
  );
  if (Option.isNone(paths.signingKeysPath)) {
    return {
      configFilePath: paths.configFilePath,
      configFormat: paths.configFormat,
      configured: Option.none(),
    } satisfies ResolvedSigningKeysConfig;
  }

  const { actualPath, displayPath, isEnvReference } = paths.signingKeysPath.value;
  const readError = (cause: unknown) =>
    new GenSigningKeyReadError({ message: `failed to read signing keys: ${String(cause)}` });
  const existingKeys = paths.authEnabled
    ? yield* readSigningKeysFile(
        actualPath,
        (message) => new GenSigningKeyDecodeError({ message }),
      ).pipe(
        Effect.asSome,
        Effect.catchReason(
          "PlatformError",
          "NotFound",
          /* A missing file is created, unless the path is an env() reference left unresolved. */
          (_, cause) => (isEnvReference ? Effect.fail(readError(cause)) : Effect.succeedNone),
          (_, cause) => Effect.fail(readError(cause)),
        ),
      )
    : Option.some([{ ...DEFAULT_SIGNING_KEY }]);
  return {
    configFilePath: paths.configFilePath,
    configFormat: paths.configFormat,
    configured: Option.some({ actualPath, displayPath, existingKeys }),
  } satisfies ResolvedSigningKeysConfig;
});

const isGitIgnored = Effect.fnUntraced(function* (filePath: string, searchFrom: string) {
  const path = yield* Path.Path;
  const gitRootOption = yield* findGitRootPath(searchFrom);
  if (Option.isNone(gitRootOption)) {
    return Option.none<boolean>();
  }
  const gitRoot = gitRootOption.value;

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const relative = path.relative(gitRoot, filePath).replaceAll("\\", "/");
  // `--` terminates flag parsing so a path beginning with `-` is never read as a git option.
  const args = ["-C", gitRoot, "check-ignore", "--quiet", "--", relative];
  const options: ChildProcess.CommandOptions = {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  };

  return yield* withProcessSpan(
    "GenSigningKey.gitCheckIgnore",
    { executable: "git", argCount: args.length },
    (traceEnv) =>
      spawner.exitCode(ChildProcess.make("git", args, withChildTraceEnv(options, traceEnv))),
  ).pipe(Effect.map((exitCode) => Option.some(Number(exitCode) === 0)));
});

export const genSigningKey = Effect.fn("gen.signing-key")(function* (flags: GenSigningKeyFlags) {
  const cliSettings = yield* CommandSettings;
  const debugLogger = yield* DebugLogger;
  const telemetryState = yield* TelemetryState;
  const output = yield* Output;
  const tty = yield* Tty;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const emphasize = (text: string) => styleIfTty(tty.stdoutIsTty, "bold", text);
  const warnText = (text: string) => styleIfTty(tty.stdoutIsTty, "yellow", text);

  return yield* Effect.gen(function* () {
    // Loaded here (not above) so a malformed `.env` still flushes telemetry: `SUPABASE_YES`
    // in `supabase/.env` must be able to auto-confirm the overwrite prompt below.
    const projectEnv = yield* loadCliProjectEnvFiles(cliSettings.workdir).pipe(
      Effect.mapError((cause) => new DbConfigLoadError({ message: cause.message })),
    );
    const yes = yield* resolveYesWithProjectEnv({ ...projectEnv.values });
    // The configured signing-keys file is validated before any key is
    // generated, so a broken config fails fast without doing throwaway crypto work.
    const signingKeysConfig = yield* loadSigningKeysConfig(cliSettings.workdir);
    const key = yield* generatePrivateKey(flags.algorithm);
    const configured = signingKeysConfig.configured;

    if (Option.isNone(configured)) {
      const keyJson = yield* Schema.encodeEffect(signingKeyJson)(key).pipe(Effect.orDie);
      yield* output.raw(`${keyJson}\n`, "stdout");
      const defaultPath = path.join("supabase", "signing_keys.json");
      const snippet =
        signingKeysConfig.configFormat === "json"
          ? '{ "auth": { "signing_keys_path": "./signing_keys.json" } }'
          : '[auth]\nsigning_keys_path = "./signing_keys.json"';
      const appendCommand = `supabase gen signing-key --algorithm ${flags.algorithm} --append`;
      yield* emitSuccessTrailer(
        `\nTo enable JWT signing keys in your local project:\n1. Set the keys path in your ${emphasize(escapeControlCharacters(signingKeysConfig.configFilePath))}\n\n${snippet}\n\n2. Run ${emphasize(appendCommand)} to create ${emphasize(defaultPath)}\n\nTo save this key by hand instead, wrap it in [ ] in that file.\n\n`,
      );
      return;
    }

    const { existingKeys } = configured.value;
    /* A missing file has nothing to overwrite, so it is created without the prompt. */
    const append = flags.append || Option.isNone(existingKeys);
    const nextKeys = append
      ? [...Option.getOrElse(existingKeys, () => []), key]
      : yield* Effect.gen(function* () {
          // Fail closed instead of relying on `promptYesNo`'s default-true fallback: this
          // command has no structured json/stream-json output, so silently overwriting key
          // material on a machine-output TTY would be worse than erroring.
          const confirmed =
            !yes && tty.stdinIsTty && output.format !== "text"
              ? false
              : yield* promptYesNo(
                  // Presents a text-shaped `output` so `promptYesNo` reads piped stdin instead
                  // of short-circuiting on `output.format !== "text"`; the prompt itself always
                  // writes to stderr, so this never touches the machine-readable stdout payload.
                  output.format === "text" ? output : { ...output, format: "text" },
                  yes,
                  `Do you want to overwrite the existing ${emphasize(configured.value.displayPath)} file?`,
                  true,
                );
          if (!confirmed) {
            return yield* new GenSigningKeyCancelledError({ message: CONTEXT_CANCELED_MESSAGE });
          }
          return [key];
        });

    const nextKeysJson = yield* Schema.encodeEffect(signingKeysFileJson)(nextKeys).pipe(
      Effect.orDie,
    );
    const { actualPath } = configured.value;
    const contents = `${nextKeysJson}\n`;
    const writeError = (cause: unknown) =>
      new GenSigningKeyWriteError({ message: `failed to open signing key: ${String(cause)}` });
    if (Option.isSome(existingKeys)) {
      yield* fs
        .writeFileString(actualPath, contents, { mode: 0o600 })
        .pipe(Effect.mapError(writeError));
    } else {
      /* Publish the new file whole, never replacing one another run created after the read. */
      const created = yield* Effect.uninterruptible(
        fs
          .makeDirectory(path.dirname(actualPath), { recursive: true })
          .pipe(Effect.andThen(createCliConfigDocumentText(actualPath, contents, 0o600))),
      ).pipe(
        Effect.catchTags({
          CliConfigWriteError: (error) => Effect.fail(writeError(error.cause)),
          PlatformError: (error) => Effect.fail(writeError(error)),
        }),
      );
      if (!created) {
        return yield* writeError(
          `${actualPath} already exists, if it is a valid keys file rerun this command with --append to add a new key to it, or point signing_keys_path at an unused path`,
        );
      }
    }

    yield* output.raw(
      `JWT signing key appended to: ${emphasize(configured.value.displayPath)} (now contains ${nextKeys.length} keys)\n`,
      "stderr",
    );

    if (nextKeys.length === 1) {
      const ignored = yield* isGitIgnored(configured.value.actualPath, cliSettings.workdir).pipe(
        Effect.tapError((cause) => debugLogger.debug(String(cause))),
        Effect.orElseSucceed(() => Option.none<boolean>()),
      );
      if (Option.isSome(ignored) && !ignored.value) {
        yield* output.raw(
          `${warnText("IMPORTANT:")} Add your signing key path to .gitignore to prevent committing to version control.\n`,
          "stderr",
        );
      }
    }
  }).pipe(Effect.ensuring(telemetryState.flush));
});
