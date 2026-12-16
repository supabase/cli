import {
  Cause,
  Config,
  ConfigProvider,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Result,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { normalizeKeyringToken } from "../shared/auth/keyring-token.ts";
import { DebugLogger, type DebugLoggerShape } from "../shared/output/debug-logger.service.ts";
import { Output } from "../shared/output/output.service.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { ACCESS_TOKEN_PATTERN, validateAccessToken } from "./access-token.ts";
import { CommandCredentials } from "./command-credentials.service.ts";
import { CredentialDeleteError, DeleteTokenError, NotLoggedInError } from "./errors.ts";

const KEYRING_SERVICE = "Supabase CLI";
const LEGACY_KEYRING_ACCOUNT = "access-token";
const WSL_OSRELEASE_PATH = "/proc/sys/kernel/osrelease";

const NOT_LOGGED_IN_MESSAGE = "You were not logged in, nothing to do.";

type KeyringModule = typeof import("@napi-rs/keyring");
type KeyringEntry = InstanceType<KeyringModule["AsyncEntry"]>;
type RuntimePlatform = NodeJS.Platform;

const detectWsl = (fs: FileSystem.FileSystem): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const exists = yield* fs.exists(WSL_OSRELEASE_PATH).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return false;
    const content = yield* fs
      .readFileString(WSL_OSRELEASE_PATH)
      .pipe(Effect.orElseSucceed(() => ""));
    return content.includes("WSL") || content.includes("Microsoft");
  });

/* Best-effort paths treat a store that cannot open like an empty one. */
const openEntry = (
  module: KeyringModule,
  account: string,
): Effect.Effect<KeyringEntry, Cause.UnknownError> =>
  Effect.try(() => new module.AsyncEntry(KEYRING_SERVICE, account));

/* Async so a pending macOS Keychain dialog blocks no thread and Ctrl-C aborts the wait. */
const readEntryPassword = (entry: KeyringEntry): Effect.Effect<string | null> =>
  Effect.tryPromise((signal) => entry.getPassword(signal)).pipe(Effect.orElseSucceed(() => null));

const deleteEntry = (entry: KeyringEntry): Effect.Effect<boolean, Cause.UnknownError> =>
  Effect.tryPromise((signal) => entry.deleteCredential(signal));

/* An upgraded ad hoc signed binary blocks on a Keychain dialog with no output; name it. */
const keychainHint =
  (platform: RuntimePlatform, output: typeof Output.Service, escapeHatch = "") =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    platform !== "darwin"
      ? effect
      : output
          .raw(
            `Waiting for macOS Keychain access. Click Always Allow in the Keychain dialog${escapeHatch}.\n`,
            "stderr",
          )
          .pipe(
            Effect.delay("2 seconds"),
            Effect.forkScoped,
            Effect.andThen(effect),
            Effect.scoped,
          );

const tryKeyringRead = (
  module: KeyringModule,
  account: string,
  platform: RuntimePlatform,
): Effect.Effect<Option.Option<string>> =>
  openEntry(module, account).pipe(
    Effect.flatMap(readEntryPassword),
    Effect.map((value) => {
      if (value && value.length > 0) return Option.some(normalizeKeyringToken(value));

      if (platform === "win32") {
        const windowsValue = readWindowsTarget(module, account);
        if (windowsValue && windowsValue.length > 0) {
          return Option.some(normalizeKeyringToken(windowsValue));
        }
      }

      return Option.none<string>();
    }),
    /* A store that cannot open skips the win32 target probe too. */
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const tryKeyringWrite = (
  module: KeyringModule,
  account: string,
  token: string,
  platform: RuntimePlatform,
): Effect.Effect<boolean> =>
  platform === "win32"
    ? Effect.sync(() => writeWindowsTarget(module, account, token))
    : Effect.tryPromise((signal) =>
        new module.AsyncEntry(KEYRING_SERVICE, account).setPassword(token, signal),
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

const tryKeyringDelete = (
  module: KeyringModule,
  account: string,
  platform: RuntimePlatform,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    let deleted = false;

    const entry = yield* openEntry(module, account);
    if (yield* readEntryPassword(entry)) {
      yield* deleteEntry(entry);
      deleted = true;
    }

    if (platform === "win32" && probeWindowsTarget(module, account) !== "absent") {
      deleted = deleteWindowsTarget(module, account) || deleted;
    }

    return deleted;
  }).pipe(Effect.orElseSucceed(() => false));

function windowsCredentialTarget(account: string): string {
  return `${KEYRING_SERVICE}:${account}`;
}

function readWindowsTarget(module: KeyringModule, account: string): string | null {
  try {
    const credentials = module.findCredentials(KEYRING_SERVICE, windowsCredentialTarget(account));
    const credential = credentials.find((item) => item.account === account);
    return credential ? normalizeWindowsPassword(credential.password) : null;
  } catch {
    return null;
  }
}

// `Entry.withTarget` is avoided as a probe since its constructor writes an empty placeholder. A
// `findCredentials` throw is ambiguous, so it's reported as `"unknown"`, never assumed present.
type WindowsTargetProbe = "present" | "absent" | "unknown";

function probeWindowsTarget(module: KeyringModule, account: string): WindowsTargetProbe {
  try {
    const credentials = module.findCredentials(KEYRING_SERVICE, windowsCredentialTarget(account));
    // An empty password is an orphaned placeholder, not a real credential.
    const credential = credentials.find(
      (item) => item.account === account && item.password.length > 0,
    );
    return credential ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

// Constructing `withTarget` always leaves something at that target — the real
// credential, or the placeholder — so a delete that follows is never a
// legitimate "nothing to delete": any non-success is surfaced.
const deleteProbedWindowsTarget = <E>(
  module: KeyringModule,
  account: string,
  onFailure: (cause: unknown) => E,
): Effect.Effect<boolean, E> =>
  Effect.gen(function* () {
    const result = yield* Effect.try(() =>
      module.Entry.withTarget(
        windowsCredentialTarget(account),
        KEYRING_SERVICE,
        account,
      ).deleteCredential(),
    ).pipe(Effect.result);
    if (Result.isSuccess(result) && result.success) return true;
    const cause = Result.isFailure(result) ? result.failure : "credential was not removed";
    return yield* Effect.fail(onFailure(cause));
  });

function normalizeWindowsPassword(value: string): string {
  const direct = normalizeKeyringToken(value);
  if (ACCESS_TOKEN_PATTERN.test(direct)) return direct;

  // Legacy Windows CredentialBlob values are raw UTF-8 bytes, which the keyring search API
  // can surface packed into UTF-16 code units; unpack each back into the original byte sequence.
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    bytes.push(code & 0xff);
    const high = (code >> 8) & 0xff;
    if (high !== 0) bytes.push(high);
  }
  return Buffer.from(bytes).toString("utf8");
}

function writeWindowsTarget(module: KeyringModule, account: string, token: string): boolean {
  try {
    const entry = module.Entry.withTarget(
      windowsCredentialTarget(account),
      KEYRING_SERVICE,
      account,
    );
    entry.setSecret(Buffer.from(token, "utf8"));
    return true;
  } catch {
    return false;
  }
}

function deleteWindowsTarget(module: KeyringModule, account: string): boolean {
  try {
    const entry = module.Entry.withTarget(
      windowsCredentialTarget(account),
      KEYRING_SERVICE,
      account,
    );
    return entry.deleteCredential();
  } catch {
    return false;
  }
}
// Deletes the project database-password keyring entry, ignoring "nothing to delete" and
// surfacing only a real failure. Each entry is probed first, since deleting an absent macOS
// entry blocks on a Keychain prompt; on Windows a separate `withTarget` entry is also probed.
const deleteKeyringEntryStrict = (
  module: KeyringModule,
  account: string,
  platform: RuntimePlatform,
): Effect.Effect<boolean, CredentialDeleteError> =>
  Effect.gen(function* () {
    let deleted = false;

    /* Opened outside the probe so a store that cannot open still fails the delete. */
    const plain = new module.AsyncEntry(KEYRING_SERVICE, account);
    if (yield* readEntryPassword(plain)) {
      yield* deleteEntry(plain).pipe(
        Effect.mapError(
          (error) =>
            new CredentialDeleteError({
              message: `failed to delete project credential: ${String(error.cause)}`,
            }),
        ),
      );
      deleted = true;
    }

    if (platform === "win32" && probeWindowsTarget(module, account) !== "absent") {
      const removed = yield* deleteProbedWindowsTarget(
        module,
        account,
        (cause) =>
          new CredentialDeleteError({
            message: `failed to delete project credential: ${String(cause)}`,
          }),
      );
      deleted ||= removed;
    }

    return deleted;
  });

// Deletes the profile's access-token keyring entry. Returns "notFound" when nothing existed
// (not an error) so the caller can treat that as already logged out.
const deleteProfileKeyringEntry = (
  module: KeyringModule,
  account: string,
  platform: RuntimePlatform,
): Effect.Effect<"deleted" | "notFound", DeleteTokenError> =>
  Effect.gen(function* () {
    let found = false;

    /* Opened outside the probe so a store that cannot open still fails the delete. */
    const plain = new module.AsyncEntry(KEYRING_SERVICE, account);
    if (yield* readEntryPassword(plain)) {
      yield* deleteEntry(plain).pipe(
        Effect.mapError(
          (error) =>
            new DeleteTokenError({
              message: `failed to delete access token from keyring: ${String(error.cause)}`,
            }),
        ),
      );
      found = true;
    }

    if (platform === "win32" && probeWindowsTarget(module, account) !== "absent") {
      const removed = yield* deleteProbedWindowsTarget(
        module,
        account,
        (cause) =>
          new DeleteTokenError({
            message: `failed to delete access token from keyring: ${String(cause)}`,
          }),
      );
      found ||= removed;
    }

    return found ? "deleted" : "notFound";
  });

// Best-effort wipe of the "Supabase CLI" keyring namespace; errors are swallowed so one stuck
// credential can't abort logout. Windows credentials are also written under a separate
// target-shaped form, invisible to the plain enumeration, so they're swept separately.
const deleteAllKeyringEntries = (
  module: KeyringModule,
  platform: RuntimePlatform,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (platform === "win32") {
      yield* Effect.sync(() => {
        try {
          const entries = module.findCredentials(
            KEYRING_SERVICE,
            `${windowsCredentialTarget("")}*`,
          );
          for (const { account } of entries) {
            deleteWindowsTarget(module, account);
          }
        } catch {
          // best-effort
        }
      });
    }

    const entries = yield* Effect.tryPromise((signal) =>
      module.findCredentialsAsync(KEYRING_SERVICE, undefined, signal),
    ).pipe(Effect.option);
    if (Option.isNone(entries)) return;
    /* best-effort per entry */
    yield* Effect.forEach(
      entries.value,
      ({ account }) => openEntry(module, account).pipe(Effect.flatMap(deleteEntry), Effect.ignore),
      { discard: true },
    );
  });

// `SUPABASE_NO_KEYRING=1` disables the OS keyring entirely; without it, unconditional keyring
// access blocks on a Keychain authorization prompt in non-interactive/CI contexts.
const loadKeyringModule = (
  fs: FileSystem.FileSystem,
  noKeyring: Option.Option<string>,
): Effect.Effect<Option.Option<KeyringModule>> =>
  Effect.gen(function* () {
    const wsl = yield* detectWsl(fs);
    return wsl || (Option.isSome(noKeyring) && noKeyring.value === "1")
      ? Option.none<KeyringModule>()
      : yield* Effect.tryPromise(() => import("@napi-rs/keyring")).pipe(Effect.option);
  });

interface KeyringToken {
  readonly value: string;
  readonly account: "profile" | "legacy";
}

// Keyring chain for a given profile account: profile key first, then the legacy `access-token`
// key. Callers must pass the already-reconciled profile name.
const lookupKeyringForAccount = (
  keyringModule: Option.Option<KeyringModule>,
  profileAccount: string,
  platform: RuntimePlatform,
  output: typeof Output.Service,
): Effect.Effect<Option.Option<KeyringToken>> =>
  Effect.gen(function* () {
    if (Option.isNone(keyringModule)) return Option.none<KeyringToken>();
    const reads = Effect.gen(function* () {
      const profileResult = yield* tryKeyringRead(keyringModule.value, profileAccount, platform);
      if (Option.isSome(profileResult)) {
        return Option.some<KeyringToken>({ value: profileResult.value, account: "profile" });
      }
      const legacyResult = yield* tryKeyringRead(
        keyringModule.value,
        LEGACY_KEYRING_ACCOUNT,
        platform,
      );
      return Option.map(legacyResult, (value): KeyringToken => ({ value, account: "legacy" }));
    });
    return yield* reads.pipe(
      keychainHint(platform, output, ", or set SUPABASE_ACCESS_TOKEN to skip the Keychain"),
    );
  });

const logKeyringSource = (
  token: Option.Option<KeyringToken>,
  profileAccount: string,
  debugLogger: DebugLoggerShape,
): Effect.Effect<Option.Option<string>> =>
  Effect.gen(function* () {
    if (Option.isNone(token)) return Option.none<string>();
    yield* debugLogger.debug(
      token.value.account === "profile"
        ? `Using access token for profile: ${profileAccount}`
        : "Using access token from credentials store...",
    );
    return Option.some(token.value.value);
  });

const readFallbackFile = (
  fs: FileSystem.FileSystem,
  fallbackPath: string,
): Effect.Effect<Option.Option<string>, PlatformError> =>
  Effect.gen(function* () {
    const exists = yield* fs.exists(fallbackPath);
    if (!exists) return Option.none<string>();
    const content = yield* fs.readFileString(fallbackPath);
    const trimmed = content.trim();
    return trimmed.length === 0 ? Option.none<string>() : Option.some(trimmed);
  });

/**
 * Resolves an access token for an explicit profile account: env token → keyring (profile
 * account, then legacy account) → fallback file. Used by commands that reconcile a
 * profile resolved from raw argv after `CommandCredentials` already captured a different one at
 * construction. Fails with the same validation error as `resolveAccessToken` and propagates
 * credential storage failures.
 */
export const accessTokenForProfile = Effect.fn("CommandCredentials.accessTokenForProfile")(
  function* (profileAccount: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtimeInfo = yield* RuntimeInfo;
    const cliSettings = yield* CommandSettings;
    const configProvider = yield* ConfigProvider.ConfigProvider;
    // Keeps the logger optional — a no-op outside the real CLI tree.
    const debugLogger: DebugLoggerShape = Option.getOrElse(
      yield* Effect.serviceOption(DebugLogger),
      () => ({ debug: () => Effect.void, http: () => Effect.void }),
    );

    if (Option.isSome(cliSettings.accessToken)) {
      yield* debugLogger.debug("Using access token from env var...");
      yield* validateAccessToken(Redacted.value(cliSettings.accessToken.value));
      return Option.some(cliSettings.accessToken.value);
    }

    const noKeyring = yield* Config.option(Config.String("SUPABASE_NO_KEYRING")).parse(
      configProvider,
    );
    const keyringModule = yield* loadKeyringModule(fs, noKeyring);
    const keyringValue = yield* logKeyringSource(
      yield* lookupKeyringForAccount(
        keyringModule,
        profileAccount,
        runtimeInfo.platform,
        yield* Output,
      ),
      profileAccount,
      debugLogger,
    );
    if (Option.isSome(keyringValue)) {
      yield* validateAccessToken(keyringValue.value);
      return Option.some(Redacted.make(keyringValue.value));
    }

    const fallbackPath = path.join(cliSettings.supabaseHome, "access-token");
    const fileValue = yield* readFallbackFile(fs, fallbackPath);
    if (Option.isSome(fileValue)) {
      yield* debugLogger.debug(`Using access token from file: ${fallbackPath}`);
      yield* validateAccessToken(fileValue.value);
      return Option.some(Redacted.make(fileValue.value));
    }

    return Option.none<Redacted.Redacted<string>>();
  },
);

const makeCommandCredentials = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const cliSettings = yield* CommandSettings;
  const configProvider = yield* ConfigProvider.ConfigProvider;
  const noKeyring = yield* Config.option(Config.String("SUPABASE_NO_KEYRING")).parse(
    configProvider,
  );
  const debugLogger = yield* DebugLogger;
  const output = yield* Output;
  const profileAccount = cliSettings.profile;

  // <SUPABASE_HOME or ~/.supabase>/access-token — fallback file path
  const fallbackDir = cliSettings.supabaseHome;
  const fallbackPath = path.join(fallbackDir, "access-token");

  const keyringModule = yield* loadKeyringModule(fs, noKeyring);
  yield* Effect.annotateCurrentSpan({ "keyring.enabled": Option.isSome(keyringModule) });
  const keychainWait = keychainHint(runtimeInfo.platform, output);

  /* Read the keychain once per command: on macOS each read by an untrusted binary prompts. */
  const [lookupKeyring, invalidateKeyring] = yield* Effect.cachedInvalidateWithTTL(
    lookupKeyringForAccount(keyringModule, profileAccount, runtimeInfo.platform, output).pipe(
      Effect.tap((token) =>
        Effect.annotateCurrentSpan({
          "keyring.entry": Option.match(token, {
            onNone: () => "none",
            onSome: ({ account }) => account,
          }),
        }),
      ),
      Effect.withSpan("CommandCredentials.readKeyring"),
    ),
    Duration.infinity,
  );
  /* Interruptible even in a finalizer and on a cache hit, so a Ctrl-C'd command never reopens the dialog. */
  const readKeyring = Effect.interruptible(lookupKeyring).pipe(
    Effect.flatMap((token) => logKeyringSource(token, profileAccount, debugLogger)),
  );

  const readFile = readFallbackFile(fs, fallbackPath);

  return CommandCredentials.of({
    getAccessToken: Effect.gen(function* () {
      if (Option.isSome(cliSettings.accessToken)) {
        yield* debugLogger.debug("Using access token from env var...");
        yield* validateAccessToken(Redacted.value(cliSettings.accessToken.value), "env");
        yield* Effect.annotateCurrentSpan({ "credential.source": "env" });
        return Option.some(cliSettings.accessToken.value);
      }

      // Skipped on WSL.
      const keyringValue = yield* readKeyring;
      if (Option.isSome(keyringValue)) {
        yield* validateAccessToken(keyringValue.value, "stored");
        yield* Effect.annotateCurrentSpan({ "credential.source": "keyring" });
        return Option.some(Redacted.make(keyringValue.value));
      }

      const fileValue = yield* readFile;
      if (Option.isSome(fileValue)) {
        yield* debugLogger.debug(`Using access token from file: ${fallbackPath}`);
        yield* validateAccessToken(fileValue.value, "stored");
        yield* Effect.annotateCurrentSpan({ "credential.source": "file" });
        return Option.some(Redacted.make(fileValue.value));
      }

      yield* Effect.annotateCurrentSpan({ "credential.source": "none" });
      return Option.none();
    }).pipe(Effect.withSpan("CommandCredentials.getAccessToken")),

    saveAccessToken: Effect.fn("CommandCredentials.saveAccessToken")(function* (token: string) {
      yield* validateAccessToken(token);
      if (Option.isSome(keyringModule)) {
        const ok = yield* tryKeyringWrite(
          keyringModule.value,
          profileAccount,
          token,
          runtimeInfo.platform,
        ).pipe(keychainWait, Effect.ensuring(invalidateKeyring));
        if (ok) {
          yield* Effect.annotateCurrentSpan({ "credential.destination": "keyring" });
          return;
        }
      }
      // The containing directory is world-readable (0755); only the token file itself must
      // be private (0600).
      yield* fs.makeDirectory(fallbackDir, { recursive: true, mode: 0o755 });
      yield* fs.writeFileString(fallbackPath, token, { mode: 0o600 });
      yield* Effect.annotateCurrentSpan({ "credential.destination": "file" });
    }),

    deleteAccessToken: Effect.gen(function* () {
      // Removes the fallback token file first; a missing file is ignored, but any other
      // failure aborts before the keyring is touched.
      yield* fs.remove(fallbackPath).pipe(
        Effect.catchTag("PlatformError", (error) =>
          Predicate.isTagged(error.reason, "NotFound")
            ? Effect.void
            : Effect.fail(
                new DeleteTokenError({
                  message: `failed to remove access token file: ${error.message}`,
                }),
              ),
        ),
      );

      // No keyring backend (WSL, `SUPABASE_NO_KEYRING`, unsupported) maps to `NotLoggedInError`.
      if (Option.isNone(keyringModule)) {
        return yield* new NotLoggedInError({ message: NOT_LOGGED_IN_MESSAGE });
      }
      // Best-effort delete of the legacy `access-token` keyring account, whose errors don't
      // affect the result; deleting the profile keyring account decides the outcome.
      const outcome = yield* tryKeyringDelete(
        keyringModule.value,
        LEGACY_KEYRING_ACCOUNT,
        runtimeInfo.platform,
      ).pipe(
        Effect.andThen(
          deleteProfileKeyringEntry(keyringModule.value, profileAccount, runtimeInfo.platform),
        ),
        keychainWait,
        Effect.ensuring(invalidateKeyring),
      );
      if (outcome === "notFound") {
        return yield* new NotLoggedInError({ message: NOT_LOGGED_IN_MESSAGE });
      }
    }).pipe(Effect.withSpan("CommandCredentials.deleteAccessToken")),

    deleteAllProjectCredentials: Effect.gen(function* () {
      if (Option.isNone(keyringModule)) return;
      yield* deleteAllKeyringEntries(keyringModule.value, runtimeInfo.platform).pipe(
        keychainWait,
        Effect.ensuring(invalidateKeyring),
      );
    }).pipe(Effect.withSpan("CommandCredentials.deleteAllProjectCredentials")),

    deleteProjectCredential: Effect.fn("CommandCredentials.deleteProjectCredential")(function* (
      projectRef: string,
    ) {
      // WSL or no keyring module: no-op success, nothing to delete.
      if (Option.isNone(keyringModule)) return false;
      return yield* deleteKeyringEntryStrict(
        keyringModule.value,
        projectRef,
        runtimeInfo.platform,
      ).pipe(keychainWait);
    }),
  });
}).pipe(Effect.withSpan("CommandCredentials.load"));

export const commandCredentialsLayer = Layer.effect(CommandCredentials, makeCommandCredentials);
