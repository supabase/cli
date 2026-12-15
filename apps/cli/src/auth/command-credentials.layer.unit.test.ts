import { describe, expect, it } from "@effect/vitest";
import { NodePath, NodeServices } from "@effect/platform-node";
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Redacted,
  Schema,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, vi } from "vitest";

import { DebugFlag, ProfileFlag, WorkdirFlag } from "../command-internal/global-flags.ts";
import { useTempWorkdir } from "../../tests/helpers/command-mocks.ts";
import { mockOutput, mockRuntimeInfo, processEnvLayer } from "../../tests/helpers/mocks.ts";
import type { Output } from "../shared/output/output.service.ts";
import { commandSettingsLayer } from "../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../command-internal/debug-logger.layer.ts";
import { commandCredentialsLayer } from "./command-credentials.layer.ts";
import { CommandCredentials } from "./command-credentials.service.ts";
import { InvalidAccessTokenError } from "./errors.ts";

const path = Effect.runSync(Effect.provide(Path.Path, NodePath.layer));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const passwords = new Map<string, string>();
let throwOnSetPassword = false;
let throwOnSetSecret = false;
const throwOnGetPasswordAccounts = new Set<string>();
const throwOnDeleteAccounts = new Set<string>();
const failDeleteAccounts = new Set<string>();
const withTargetCalls: string[] = [];
const getPasswordCalls: string[] = [];
const opaqueAccounts = new Set<string>();
let throwOnFindCredentials = false;
/* Accounts whose native store cannot open: the constructor throws before any Keychain access. */
const throwOnOpenAccounts = new Set<string>();
/* Holds AsyncEntry calls (only `method` ones when set) until approved, like a pending macOS Keychain dialog. */
let heldKeychainRead:
  | {
      readonly started: PromiseWithResolvers<void>;
      readonly approved: PromiseWithResolvers<void>;
      readonly method?: string;
    }
  | undefined;
let asyncReadCount = 0;
let lastKeychainSignal: AbortSignal | undefined;

async function awaitKeychain(signal: AbortSignal | undefined, method: string): Promise<void> {
  lastKeychainSignal = signal;
  if (heldKeychainRead !== undefined && (heldKeychainRead.method ?? method) === method) {
    heldKeychainRead.started.resolve();
    await heldKeychainRead.approved.promise;
  }
}

function openMockEntry(service: string, account: string): string {
  if (throwOnOpenAccounts.has(`${service}/${account}`))
    throw new Error("Keyring store unavailable");
  return `${service}/${account}`;
}

function readMockPassword(key: string): string | null {
  getPasswordCalls.push(key);
  if (throwOnGetPasswordAccounts.has(key)) {
    throw new Error("Keyring unavailable");
  }
  return passwords.get(key) ?? null;
}

function deleteMockCredential(key: string): boolean {
  if (throwOnDeleteAccounts.has(key)) throw new Error("Keyring delete failed");
  if (failDeleteAccounts.has(key)) return false;
  if (!passwords.has(key)) throw new Error("not found");
  passwords.delete(key);
  return true;
}

function findMockCredentials(service: string, target?: string) {
  if (throwOnFindCredentials) throw new Error("CredEnumerate failed");
  const targetName = (key: string) => key.split("/")[0]!;
  const matchesFilter = (key: string): boolean => {
    if (target === undefined) return targetName(key) === service;
    if (target.endsWith("*")) return targetName(key).startsWith(target.slice(0, -1));
    return targetName(key) === target;
  };
  const matches = Array.from(passwords.entries()).filter(([key]) => matchesFilter(key));
  if (matches.some(([key]) => opaqueAccounts.has(key))) {
    throw new Error("BadEncoding: invalid UTF-8 data in secure storage");
  }
  return matches.map(([key, password]) => ({
    account: key.split("/").at(-1)!,
    password,
  }));
}

/* Entry only keeps what the win32 target paths use, so a plain-entry sync call fails loudly. */
vi.mock("@napi-rs/keyring", () => ({
  findCredentials: (service: string, target?: string) => {
    if (target === undefined) throw new Error("plain entries are only enumerated asynchronously");
    return findMockCredentials(service, target);
  },
  findCredentialsAsync: async (service: string, target?: string, signal?: AbortSignal) => {
    await awaitKeychain(signal, "findCredentials");
    return findMockCredentials(service, target);
  },
  Entry: class Entry {
    service: string;
    account: string;
    target?: string;
    constructor(service: string, account: string, target?: string) {
      if (target === undefined) openMockEntry(service, account);
      this.service = service;
      this.account = account;
      this.target = target;
    }
    static withTarget(target: string, service: string, account: string) {
      withTargetCalls.push(`${target}/${service}/${account}`);
      const entry = new this(service, account, target);
      if (!passwords.has(entry.key())) passwords.set(entry.key(), "");
      return entry;
    }
    key(): string {
      return this.target === undefined
        ? `${this.service}/${this.account}`
        : `${this.target}/${this.service}/${this.account}`;
    }
    setSecret(value: Uint8Array): void {
      if (throwOnSetSecret) throw new Error("Keyring unavailable");
      passwords.set(this.key(), Buffer.from(value).toString("utf8"));
    }
    deleteCredential(): boolean {
      return deleteMockCredential(this.key());
    }
  },
  AsyncEntry: class AsyncEntry {
    key: string;
    constructor(service: string, account: string) {
      this.key = openMockEntry(service, account);
    }
    async getPassword(signal?: AbortSignal): Promise<string | null> {
      asyncReadCount++;
      await awaitKeychain(signal, "getPassword");
      return readMockPassword(this.key);
    }
    async setPassword(value: string, signal?: AbortSignal): Promise<void> {
      await awaitKeychain(signal, "setPassword");
      if (throwOnSetPassword) throw new Error("Keyring unavailable");
      passwords.set(this.key, value);
    }
    async deleteCredential(signal?: AbortSignal): Promise<boolean> {
      await awaitKeychain(signal, "deleteCredential");
      return deleteMockCredential(this.key);
    }
  },
}));

const tempHome = useTempWorkdir("supabase-creds-");

function makeLayer(
  opts: {
    env?: Record<string, string | undefined>;
    home?: string;
    platform?: NodeJS.Platform;
    debug?: boolean;
    fs?: Layer.Layer<FileSystem.FileSystem>;
    output?: Layer.Layer<Output>;
  } = {},
) {
  const home = opts.home ?? tempHome.current;
  const env = { HOME: home, ...opts.env };
  const envLayer = processEnvLayer(env);
  const runtimeInfoLayer = mockRuntimeInfo({
    homeDir: home,
    cwd: home,
    platform: opts.platform,
  });
  const cliSettingsLayer = commandSettingsLayer.pipe(
    Layer.provide(debugLoggerLayer),
    Layer.provide(Layer.succeed(DebugFlag, opts.debug ?? false)),
    Layer.provide(Layer.succeed(ProfileFlag, "supabase")),
    Layer.provide(Layer.succeed(WorkdirFlag, Option.none<string>())),
    Layer.provide(runtimeInfoLayer),
    Layer.provide(NodeServices.layer),
    Layer.provide(envLayer),
  );
  return commandCredentialsLayer.pipe(
    Layer.provide(cliSettingsLayer),
    Layer.provide(debugLoggerLayer),
    Layer.provide(opts.output ?? mockOutput().layer),
    Layer.provide(Layer.succeed(DebugFlag, opts.debug ?? false)),
    Layer.provide(runtimeInfoLayer),
    Layer.provide(opts.fs ?? NodeServices.layer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(envLayer),
  );
}

beforeEach(() => {
  passwords.clear();
  throwOnSetPassword = false;
  throwOnSetSecret = false;
  throwOnGetPasswordAccounts.clear();
  throwOnDeleteAccounts.clear();
  withTargetCalls.length = 0;
  getPasswordCalls.length = 0;
  opaqueAccounts.clear();
  failDeleteAccounts.clear();
  throwOnFindCredentials = false;
  throwOnOpenAccounts.clear();
  heldKeychainRead = undefined;
  asyncReadCount = 0;
  lastKeychainSignal = undefined;
});

const VALID_TOKEN = "sbp_" + "a".repeat(40);
const VALID_OAUTH_TOKEN = "sbp_oauth_" + "b".repeat(40);
const VALID_V0_TOKEN = "sbp_v0_" + "c".repeat(40);
const encodeKeyringBase64 = (token: string) =>
  `go-keyring-base64:${Buffer.from(token).toString("base64")}`;
const windowsKey = (account: string) => `Supabase CLI:${account}/Supabase CLI/${account}`;
const encodeWindowsPassword = (token: string) => {
  const bytes = Buffer.from(token, "utf8");
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 2) {
    encoded += String.fromCharCode(bytes[index]! | ((bytes[index + 1] ?? 0) << 8));
  }
  return encoded;
};

const expectSomeToken = (token: Option.Option<Redacted.Redacted<string>>, expected: string) => {
  expect(Option.isSome(token)).toBe(true);
  if (Option.isSome(token)) {
    expect(Redacted.value(token.value)).toBe(expected);
  }
};

function captureStderr() {
  return vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("commandCredentialsLayer.getAccessToken", () => {
  it.effect("surfaces a filesystem read failure instead of treating it as no token", () => {
    const fallbackPath = path.join(tempHome.current, ".supabase", "access-token");
    const fsLayer = Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (path) => Effect.succeed(!path.includes("/proc/sys/kernel/osrelease")),
        readFileString: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readFileString",
              description: "permission denied",
              pathOrDescriptor: fallbackPath,
            }),
          ),
      }),
    );
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(getAccessToken);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Exit.findErrorOption(exit);
        expect(Option.isSome(error)).toBe(true);
        if (Option.isSome(error)) expect(error.value).toBeInstanceOf(PlatformError.PlatformError);
      }
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_NO_KEYRING: "1" }, fs: fsLayer })));
  });

  it.effect("returns the SUPABASE_ACCESS_TOKEN env value (highest precedence)", () => {
    passwords.set("Supabase CLI/supabase", "sbp_" + "9".repeat(40));
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN } })));
  });

  it.effect("returns a versioned-format (sbp_v0_) env token", () =>
    Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_V0_TOKEN);
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_ACCESS_TOKEN: VALID_V0_TOKEN } }))),
  );

  it.effect("uses the keyring profile account when env is unset", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("names the Keychain dialog on macOS while the read waits, then uses the token", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const held = (heldKeychainRead = {
      started: Promise.withResolvers<void>(),
      approved: Promise.withResolvers<void>(),
    });
    const out = mockOutput();
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const fiber = yield* Effect.forkChild(getAccessToken);
      yield* Effect.promise(() => held.started.promise);
      yield* TestClock.adjust("1999 millis");
      expect(out.stderrText).toBe("");
      yield* TestClock.adjust("1 millis");
      expect(out.stderrText).toBe(
        "Waiting for macOS Keychain access. Click Always Allow in the Keychain dialog, or set SUPABASE_ACCESS_TOKEN to skip the Keychain.\n",
      );
      held.approved.resolve();
      expectSomeToken(yield* Fiber.join(fiber), VALID_TOKEN);
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(makeLayer({ platform: "darwin", output: out.layer })));
  });

  it.effect("drops the hint once a fast macOS read finishes", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const held = (heldKeychainRead = {
      started: Promise.withResolvers<void>(),
      approved: Promise.withResolvers<void>(),
    });
    const out = mockOutput();
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const fiber = yield* Effect.forkChild(getAccessToken);
      yield* Effect.promise(() => held.started.promise);
      yield* TestClock.adjust("1999 millis");
      held.approved.resolve();
      yield* TestClock.adjust("1 minute");
      expectSomeToken(yield* Fiber.join(fiber), VALID_TOKEN);
      expect(out.rawChunks).toEqual([]);
    }).pipe(Effect.provide(makeLayer({ platform: "darwin", output: out.layer })));
  });

  it.effect("cancels the Keychain read on Ctrl-C and does not reopen it in finalizers", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const held = (heldKeychainRead = {
      started: Promise.withResolvers<void>(),
      approved: Promise.withResolvers<void>(),
    });
    let finalizerRead: Exit.Exit<unknown, unknown> | undefined;
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const fiber = yield* Effect.forkChild(
        getAccessToken.pipe(
          Effect.ensuring(
            Effect.exit(getAccessToken).pipe(
              Effect.map((exit) => {
                finalizerRead = exit;
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => held.started.promise);
      yield* Fiber.interrupt(fiber);
      expect(lastKeychainSignal?.aborted).toBe(true);
      expect(finalizerRead !== undefined && Exit.hasInterrupts(finalizerRead)).toBe(true);
      expect(asyncReadCount).toBe(1);
      held.approved.resolve();
      expectSomeToken(yield* getAccessToken, VALID_TOKEN);
      expect(asyncReadCount).toBe(2);
    }).pipe(Effect.provide(makeLayer({ platform: "darwin" })));
  });

  it.effect("stays quiet while a keyring read waits on other platforms", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const held = (heldKeychainRead = {
      started: Promise.withResolvers<void>(),
      approved: Promise.withResolvers<void>(),
    });
    const out = mockOutput();
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const fiber = yield* Effect.forkChild(getAccessToken);
      yield* Effect.promise(() => held.started.promise);
      yield* TestClock.adjust("1 minute");
      held.approved.resolve();
      expectSomeToken(yield* Fiber.join(fiber), VALID_TOKEN);
      expect(out.rawChunks).toEqual([]);
    }).pipe(Effect.provide(makeLayer({ platform: "linux", output: out.layer })));
  });

  it.effect("reads the keychain once per command until the stored token changes", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const stderr = captureStderr();
    return Effect.gen(function* () {
      const { getAccessToken, saveAccessToken, deleteAccessToken, deleteAllProjectCredentials } =
        yield* CommandCredentials;
      expectSomeToken(yield* getAccessToken, VALID_TOKEN);
      expectSomeToken(yield* getAccessToken, VALID_TOKEN);
      expect(getPasswordCalls).toEqual(["Supabase CLI/supabase"]);
      const stderrText = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(stderrText.match(/Using access token for profile: supabase\n/g)).toHaveLength(2);

      yield* deleteAllProjectCredentials;
      expect(Option.isNone(yield* getAccessToken)).toBe(true);
      yield* saveAccessToken(VALID_OAUTH_TOKEN);
      expectSomeToken(yield* getAccessToken, VALID_OAUTH_TOKEN);
      yield* deleteAccessToken;
      expect(Option.isNone(yield* getAccessToken)).toBe(true);
    }).pipe(
      Effect.ensuring(Effect.sync(() => stderr.mockRestore())),
      Effect.provide(makeLayer({ debug: true })),
    );
  });

  it.effect("traces one keychain read for repeated token lookups", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      yield* getAccessToken;
      yield* getAccessToken;
      const reads = spans.filter((span) => span.name === "CommandCredentials.readKeyring");
      expect(reads.map((span) => span.attributes.get("keyring.entry"))).toEqual(["profile"]);
    }).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true), Effect.provide(makeLayer()));
  });

  it.effect("debug logs the access token source", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const stderr = captureStderr();
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
        "Using access token for profile: supabase\n",
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => stderr.mockRestore())),
      Effect.provide(makeLayer({ debug: true })),
    );
  });

  it.effect("decodes legacy keyring base64 values from the keyring profile account", () => {
    passwords.set("Supabase CLI/supabase", encodeKeyringBase64(VALID_TOKEN));
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("reads Windows credentials stored in the legacy target format", () => {
    passwords.set(windowsKey("supabase"), encodeWindowsPassword(VALID_TOKEN));
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
      expect(withTargetCalls).toEqual([]);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect("does not search legacy Windows targets on other platforms", () => {
    passwords.set(windowsKey("supabase"), VALID_TOKEN);
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expect(token).toEqual(Option.none());
      expect(withTargetCalls).toEqual([]);
    }).pipe(Effect.provide(makeLayer({ platform: "linux" })));
  });

  it.effect("falls through to the legacy access-token keyring entry", () => {
    passwords.set("Supabase CLI/access-token", VALID_OAUTH_TOKEN);
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_OAUTH_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("falls back to ~/.supabase/access-token when keyring entries miss", () => {
    const supaDir = path.join(tempHome.current, ".supabase");
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(supaDir, { recursive: true });
      yield* fs.writeFileString(path.join(supaDir, "access-token"), `${VALID_TOKEN}\n`, {
        mode: 0o600,
      });
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("falls back to SUPABASE_HOME/access-token when configured", () => {
    const supabaseHome = path.join(tempHome.current, "custom-supabase-home");
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(supabaseHome, { recursive: true });
      yield* fs.writeFileString(path.join(supabaseHome, "access-token"), `${VALID_TOKEN}\n`, {
        mode: 0o600,
      });
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_HOME: supabaseHome } })));
  });

  it.effect("returns None when no source provides a token", () =>
    Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expect(token).toEqual(Option.none());
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("fails with InvalidAccessTokenError when token format is invalid", () => {
    passwords.set("Supabase CLI/supabase", "not-a-valid-token");
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(getAccessToken);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const errorJson = yield* encodeJson(exit.cause);
        expect(errorJson).toContain("InvalidAccessTokenError");
        expect(errorJson).toContain("Invalid access token format");
      }
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("rejects an unknown version prefix (sbp_v1_)", () =>
    Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(getAccessToken);
      expect(Exit.isFailure(exit)).toBe(true);
      const errorOption = Exit.findErrorOption(exit);
      expect(Option.isSome(errorOption)).toBe(true);
      if (Option.isSome(errorOption)) {
        expect(errorOption.value).toBeInstanceOf(InvalidAccessTokenError);
      }
    }).pipe(
      Effect.provide(makeLayer({ env: { SUPABASE_ACCESS_TOKEN: "sbp_v1_" + "c".repeat(40) } })),
    ),
  );

  it.effect("rejects a versioned-format (sbp_v0_) token with a truncated payload", () =>
    Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(getAccessToken);
      expect(Exit.isFailure(exit)).toBe(true);
      const errorOption = Exit.findErrorOption(exit);
      expect(Option.isSome(errorOption)).toBe(true);
      if (Option.isSome(errorOption)) {
        expect(errorOption.value).toBeInstanceOf(InvalidAccessTokenError);
      }
    }).pipe(
      Effect.provide(makeLayer({ env: { SUPABASE_ACCESS_TOKEN: "sbp_v0_" + "c".repeat(39) } })),
    ),
  );

  it.effect("falls back to the filesystem when keyring throws", () => {
    throwOnGetPasswordAccounts.add("Supabase CLI/supabase");
    throwOnGetPasswordAccounts.add("Supabase CLI/access-token");
    const supaDir = path.join(tempHome.current, ".supabase");
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(supaDir, { recursive: true });
      yield* fs.writeFileString(path.join(supaDir, "access-token"), VALID_TOKEN, { mode: 0o600 });
      const { getAccessToken } = yield* CommandCredentials;
      const token = yield* getAccessToken;
      expectSomeToken(token, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("falls back to the filesystem when the keyring store cannot open", () => {
    throwOnOpenAccounts.add("Supabase CLI/supabase");
    throwOnOpenAccounts.add("Supabase CLI/access-token");
    const supaDir = path.join(tempHome.current, ".supabase");
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(supaDir, { recursive: true });
      yield* fs.writeFileString(path.join(supaDir, "access-token"), VALID_TOKEN, { mode: 0o600 });
      const { getAccessToken } = yield* CommandCredentials;
      expectSomeToken(yield* getAccessToken, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("win32: a keyring store that cannot open skips the legacy target search", () => {
    throwOnOpenAccounts.add("Supabase CLI/supabase");
    throwOnOpenAccounts.add("Supabase CLI/access-token");
    passwords.set(windowsKey("supabase"), encodeWindowsPassword(VALID_OAUTH_TOKEN));
    const fallbackPath = path.join(tempHome.current, ".supabase", "access-token");
    /* Only the fallback file exists, so the WSL probe reports a non-WSL host everywhere. */
    const fsLayer = Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (file) => Effect.succeed(file === fallbackPath),
        readFileString: () => Effect.succeed(VALID_TOKEN),
      }),
    );
    return Effect.gen(function* () {
      const { getAccessToken } = yield* CommandCredentials;
      expectSomeToken(yield* getAccessToken, VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer({ platform: "win32", fs: fsLayer })));
  });
});

describe("commandCredentialsLayer.saveAccessToken", () => {
  it.effect("surfaces a fallback directory write failure as PlatformError", () => {
    throwOnSetPassword = true;
    const fallbackDir = path.join(tempHome.current, ".supabase");
    const fsLayer = Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        makeDirectory: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "makeDirectory",
              description: "permission denied",
              pathOrDescriptor: fallbackDir,
            }),
          ),
      }),
    );
    return Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(saveAccessToken(VALID_TOKEN));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Exit.findErrorOption(exit);
        expect(Option.isSome(error)).toBe(true);
        if (Option.isSome(error)) expect(error.value).toBeInstanceOf(PlatformError.PlatformError);
      }
    }).pipe(Effect.provide(makeLayer({ fs: fsLayer })));
  });

  it.effect("rejects invalid token formats up front", () =>
    Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(saveAccessToken("nope"));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(yield* encodeJson(exit.cause)).toContain("InvalidAccessTokenError");
      }
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("writes to the keyring profile entry when available", () =>
    Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_TOKEN);
      expect(passwords.get("Supabase CLI/supabase")).toBe(VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("saves a versioned-format (sbp_v0_) token", () =>
    Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_V0_TOKEN);
      expect(passwords.get("Supabase CLI/supabase")).toBe(VALID_V0_TOKEN);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("writes Windows credentials under the legacy target name", () =>
    Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_TOKEN);
      expect(passwords.get(windowsKey("supabase"))).toBe(VALID_TOKEN);
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" }))),
  );

  it.effect("falls back to the shared token file when Windows target writes fail", () => {
    throwOnSetSecret = true;
    return Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_TOKEN);
      expect(passwords.get(windowsKey("supabase")) ?? "").toBe("");
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
      const fs = yield* FileSystem.FileSystem;
      const content = yield* fs.readFileString(
        path.join(tempHome.current, ".supabase", "access-token"),
      );
      expect(content).toBe(VALID_TOKEN);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect("falls back to the filesystem when the keyring write throws", () => {
    throwOnSetPassword = true;
    // Deterministic mode assertions require a permissive umask.
    const prevUmask = process.umask(0);
    return Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_TOKEN);
      const fs = yield* FileSystem.FileSystem;
      const fallbackDir = path.join(tempHome.current, ".supabase");
      const fallbackPath = path.join(fallbackDir, "access-token");
      const content = yield* fs.readFileString(fallbackPath);
      expect(content).toBe(VALID_TOKEN);
      expect((yield* fs.stat(fallbackDir)).mode & 0o777).toBe(0o755);
      expect((yield* fs.stat(fallbackPath)).mode & 0o777).toBe(0o600);
    }).pipe(
      Effect.provide(makeLayer()),
      Effect.ensuring(Effect.sync(() => process.umask(prevUmask))),
    );
  });

  it.effect("filesystem fallback honors SUPABASE_HOME when configured", () => {
    throwOnSetPassword = true;
    const supabaseHome = path.join(tempHome.current, "custom-supabase-home");
    return Effect.gen(function* () {
      const { saveAccessToken } = yield* CommandCredentials;
      yield* saveAccessToken(VALID_TOKEN);
      const fs = yield* FileSystem.FileSystem;
      const content = yield* fs.readFileString(path.join(supabaseHome, "access-token"));
      expect(content).toBe(VALID_TOKEN);
      expect(yield* fs.exists(path.join(tempHome.current, ".supabase", "access-token"))).toBe(
        false,
      );
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_HOME: supabaseHome } })));
  });
});

describe("commandCredentialsLayer.deleteAccessToken", () => {
  const seedTokenFile = Effect.fnUntraced(function* (home: string, token = VALID_TOKEN) {
    const fs = yield* FileSystem.FileSystem;
    const supaDir = path.join(home, ".supabase");
    yield* fs.makeDirectory(supaDir, { recursive: true });
    yield* fs.writeFileString(path.join(supaDir, "access-token"), token, { mode: 0o600 });
  });
  const tokenFileExists = Effect.fnUntraced(function* (home: string) {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.exists(path.join(home, ".supabase", "access-token"));
  });

  it.effect("logged in via keyring profile entry → deletes file + entry, succeeds", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    passwords.set("Supabase CLI/access-token", VALID_OAUTH_TOKEN);
    return Effect.gen(function* () {
      yield* seedTokenFile(tempHome.current);
      const { deleteAccessToken } = yield* CommandCredentials;
      yield* deleteAccessToken;
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
      expect(passwords.has("Supabase CLI/access-token")).toBe(false);
      expect(yield* tokenFileExists(tempHome.current)).toBe(false);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("logged in via keyring profile entry → deletes the SUPABASE_HOME file", () => {
    const supabaseHome = path.join(tempHome.current, "custom-supabase-home");
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(supabaseHome, { recursive: true });
      yield* fs.writeFileString(path.join(supabaseHome, "access-token"), VALID_TOKEN, {
        mode: 0o600,
      });
      const { deleteAccessToken } = yield* CommandCredentials;
      yield* deleteAccessToken;
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
      expect(yield* fs.exists(path.join(supabaseHome, "access-token"))).toBe(false);
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_HOME: supabaseHome } })));
  });

  it.effect(
    "keyring profile entry absent → NotLoggedInError even though the file was removed",
    () => {
      return Effect.gen(function* () {
        yield* seedTokenFile(tempHome.current);
        const { deleteAccessToken } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteAccessToken);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(yield* encodeJson(exit.cause)).toContain("NotLoggedInError");
          expect(yield* encodeJson(exit.cause)).toContain("You were not logged in, nothing to do.");
        }
        expect(yield* tokenFileExists(tempHome.current)).toBe(false);
      }).pipe(Effect.provide(makeLayer()));
    },
  );

  it.effect("win32: no legacy target credential → NotLoggedInError, nothing fabricated", () => {
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(yield* encodeJson(exit.cause)).toContain("NotLoggedInError");
      }
      expect(passwords.has(windowsKey("supabase"))).toBe(false);
      expect(withTargetCalls).toEqual([]);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect("win32: an empty placeholder legacy target → NotLoggedInError", () => {
    passwords.set(windowsKey("supabase"), "");
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(yield* encodeJson(exit.cause)).toContain("NotLoggedInError");
      }
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect(
    "keyring unavailable (SUPABASE_NO_KEYRING) with token in file → removes file, still NotLoggedIn",
    () => {
      return Effect.gen(function* () {
        yield* seedTokenFile(tempHome.current);
        const { deleteAccessToken } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteAccessToken);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(yield* encodeJson(exit.cause)).toContain("NotLoggedInError");
        }
        expect(yield* tokenFileExists(tempHome.current)).toBe(false);
      }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_NO_KEYRING: "1" } })));
    },
  );

  it.effect("file remove error (non-ENOENT) → DeleteTokenError before touching keyring", () => {
    const home = tempHome.current;
    const env = { HOME: home };
    const tokenPath = path.join(home, ".supabase", "access-token");
    // Seeds a profile keyring entry to prove the keyring is never touched once the file removal fails.
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    const runtimeInfoLayer = mockRuntimeInfo({ homeDir: home, cwd: home });
    const fsLayer = Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (p) => Effect.succeed(p === tokenPath),
        remove: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
              description: "permission denied",
              pathOrDescriptor: tokenPath,
            }),
          ),
      }),
    );
    const cliSettingsLayer = commandSettingsLayer.pipe(
      Layer.provide(debugLoggerLayer),
      Layer.provide(Layer.succeed(DebugFlag, false)),
      Layer.provide(Layer.succeed(ProfileFlag, "supabase")),
      Layer.provide(Layer.succeed(WorkdirFlag, Option.none<string>())),
      Layer.provide(runtimeInfoLayer),
      Layer.provide(NodeServices.layer),
      Layer.provide(processEnvLayer(env)),
    );
    const layer = commandCredentialsLayer.pipe(
      Layer.provide(cliSettingsLayer),
      Layer.provide(debugLoggerLayer),
      Layer.provide(mockOutput().layer),
      Layer.provide(Layer.succeed(DebugFlag, false)),
      Layer.provide(runtimeInfoLayer),
      Layer.provide(fsLayer),
      Layer.provide(NodeServices.layer),
      Layer.provide(processEnvLayer(env)),
    );
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(yield* encodeJson(exit.cause)).toContain("DeleteTokenError");
        expect(yield* encodeJson(exit.cause)).toContain("failed to remove access token file");
      }
      expect(passwords.has("Supabase CLI/supabase")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("real profile-keyring delete error → DeleteTokenError", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    throwOnDeleteAccounts.add("Supabase CLI/supabase");
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(yield* encodeJson(exit.cause)).toContain("DeleteTokenError");
        expect(yield* encodeJson(exit.cause)).toContain(
          "failed to delete access token from keyring",
        );
      }
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("win32: deletes both the plain and the legacy Windows target entries", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    passwords.set(windowsKey("supabase"), VALID_TOKEN);
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      yield* deleteAccessToken;
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
      expect(passwords.has(windowsKey("supabase"))).toBe(false);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect(
    "win32: deletes a legacy target whose blob getPassword/findCredentials can't decode",
    () => {
      passwords.set(windowsKey("supabase"), VALID_TOKEN);
      opaqueAccounts.add(windowsKey("supabase"));
      return Effect.gen(function* () {
        const { deleteAccessToken } = yield* CommandCredentials;
        yield* deleteAccessToken;
        expect(passwords.has(windowsKey("supabase"))).toBe(false);
      }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
    },
  );

  it.effect(
    "win32: a confirmed legacy target whose delete returns false → DeleteTokenError",
    () => {
      passwords.set(windowsKey("supabase"), VALID_TOKEN);
      failDeleteAccounts.add(windowsKey("supabase"));
      return Effect.gen(function* () {
        const { deleteAccessToken } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteAccessToken);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(yield* encodeJson(exit.cause)).toContain("DeleteTokenError");
        }
        expect(passwords.has(windowsKey("supabase"))).toBe(true);
      }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
    },
  );

  it.effect("win32: an enumeration hiccup alone does not block logout", () => {
    throwOnFindCredentials = true;
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(exit._tag).toBe("Success");
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect(
    "win32: an enumeration failure whose target also fails to delete → DeleteTokenError",
    () => {
      throwOnFindCredentials = true;
      failDeleteAccounts.add(windowsKey("supabase"));
      return Effect.gen(function* () {
        const { deleteAccessToken } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteAccessToken);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(yield* encodeJson(exit.cause)).toContain("DeleteTokenError");
        }
      }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
    },
  );

  it.effect("legacy-keyring delete error is swallowed and does not change the outcome", () => {
    passwords.set("Supabase CLI/supabase", VALID_TOKEN);
    passwords.set("Supabase CLI/access-token", VALID_OAUTH_TOKEN);
    throwOnDeleteAccounts.add("Supabase CLI/access-token");
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      yield* deleteAccessToken;
      expect(passwords.has("Supabase CLI/supabase")).toBe(false);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("a keyring store that cannot open fails logout instead of 'not logged in'", () => {
    throwOnOpenAccounts.add("Supabase CLI/supabase");
    throwOnOpenAccounts.add("Supabase CLI/access-token");
    return Effect.gen(function* () {
      const { deleteAccessToken } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAccessToken);
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
        "Keyring store unavailable",
      );
    }).pipe(Effect.provide(makeLayer()));
  });
});

describe("commandCredentialsLayer.deleteAllProjectCredentials", () => {
  it.effect("deletes every Supabase CLI keyring entry", () => {
    passwords.set("Supabase CLI/abcdefghijklmnopqrs1", "secret-1");
    passwords.set("Supabase CLI/abcdefghijklmnopqrs2", "secret-2");
    return Effect.gen(function* () {
      const { deleteAllProjectCredentials } = yield* CommandCredentials;
      yield* deleteAllProjectCredentials;
      expect(passwords.has("Supabase CLI/abcdefghijklmnopqrs1")).toBe(false);
      expect(passwords.has("Supabase CLI/abcdefghijklmnopqrs2")).toBe(false);
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("no-ops when the keyring is unavailable", () => {
    passwords.set("Supabase CLI/abcdefghijklmnopqrs1", "secret-1");
    return Effect.gen(function* () {
      const { deleteAllProjectCredentials } = yield* CommandCredentials;
      yield* deleteAllProjectCredentials;
      expect(passwords.has("Supabase CLI/abcdefghijklmnopqrs1")).toBe(true);
    }).pipe(Effect.provide(makeLayer({ env: { SUPABASE_NO_KEYRING: "1" } })));
  });

  it.effect("never fails even when an individual delete throws", () => {
    passwords.set("Supabase CLI/abcdefghijklmnopqrs1", "secret-1");
    throwOnDeleteAccounts.add("Supabase CLI/abcdefghijklmnopqrs1");
    return Effect.gen(function* () {
      const { deleteAllProjectCredentials } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteAllProjectCredentials);
      expect(exit._tag).toBe("Success");
    }).pipe(Effect.provide(makeLayer()));
  });

  it.effect("win32: deletes legacy target-shaped project credentials", () => {
    passwords.set(windowsKey("abcdefghijklmnopqrs1"), "secret-1");
    passwords.set(windowsKey("abcdefghijklmnopqrs2"), "secret-2");
    return Effect.gen(function* () {
      const { deleteAllProjectCredentials } = yield* CommandCredentials;
      yield* deleteAllProjectCredentials;
      expect(passwords.has(windowsKey("abcdefghijklmnopqrs1"))).toBe(false);
      expect(passwords.has(windowsKey("abcdefghijklmnopqrs2"))).toBe(false);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect(
    "win32: a single undecodable entry aborts the legacy target sweep without failing logout",
    () => {
      passwords.set(windowsKey("abcdefghijklmnopqrs1"), "secret-1");
      passwords.set(windowsKey("abcdefghijklmnopqrs2"), "secret-2");
      opaqueAccounts.add(windowsKey("abcdefghijklmnopqrs1"));
      return Effect.gen(function* () {
        const { deleteAllProjectCredentials } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteAllProjectCredentials);
        expect(exit._tag).toBe("Success");
        expect(passwords.has(windowsKey("abcdefghijklmnopqrs1"))).toBe(true);
        expect(passwords.has(windowsKey("abcdefghijklmnopqrs2"))).toBe(true);
      }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
    },
  );
});

describe("commandCredentialsLayer.deleteProjectCredential", () => {
  it.effect("win32: deletes a legacy target-shaped project credential", () => {
    passwords.set(windowsKey("abcdefghijklmnopqrs1"), "db-password");
    return Effect.gen(function* () {
      const { deleteProjectCredential } = yield* CommandCredentials;
      const deleted = yield* deleteProjectCredential("abcdefghijklmnopqrs1");
      expect(deleted).toBe(true);
      expect(passwords.has(windowsKey("abcdefghijklmnopqrs1"))).toBe(false);
    }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
  });

  it.effect(
    "win32: a confirmed project credential whose delete fails → CredentialDeleteError",
    () => {
      passwords.set(windowsKey("abcdefghijklmnopqrs1"), "db-password");
      throwOnDeleteAccounts.add(windowsKey("abcdefghijklmnopqrs1"));
      return Effect.gen(function* () {
        const { deleteProjectCredential } = yield* CommandCredentials;
        const exit = yield* Effect.exit(deleteProjectCredential("abcdefghijklmnopqrs1"));
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(yield* encodeJson(exit.cause)).toContain("CredentialDeleteError");
        }
      }).pipe(Effect.provide(makeLayer({ platform: "win32" })));
    },
  );

  it.effect("a keyring store that cannot open fails unlink instead of reporting success", () => {
    throwOnOpenAccounts.add("Supabase CLI/abcdefghijklmnopqrs1");
    return Effect.gen(function* () {
      const { deleteProjectCredential } = yield* CommandCredentials;
      const exit = yield* Effect.exit(deleteProjectCredential("abcdefghijklmnopqrs1"));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
        "Keyring store unavailable",
      );
    }).pipe(Effect.provide(makeLayer()));
  });
});

describe("commandCredentialsLayer on a pending macOS Keychain dialog", () => {
  const PROJECT_REF = "abcdefghijklmnopqrs1";
  const HINT = "Waiting for macOS Keychain access. Click Always Allow in the Keychain dialog.\n";
  const operations: ReadonlyArray<{
    readonly name: string;
    readonly run: (credentials: CommandCredentials["Service"]) => Effect.Effect<unknown, Error>;
    readonly approved: () => void;
    readonly deletes?: true;
  }> = [
    {
      name: "login over an existing item",
      run: (credentials) => credentials.saveAccessToken(VALID_TOKEN),
      approved: () => expect(passwords.get("Supabase CLI/supabase")).toBe(VALID_TOKEN),
    },
    {
      name: "logout",
      deletes: true,
      run: (credentials) => credentials.deleteAccessToken,
      approved: () => expect(passwords.has("Supabase CLI/supabase")).toBe(false),
    },
    {
      name: "the logout project credential sweep",
      deletes: true,
      run: (credentials) => credentials.deleteAllProjectCredentials,
      approved: () => expect(passwords.has(`Supabase CLI/${PROJECT_REF}`)).toBe(false),
    },
    {
      name: "unlink",
      deletes: true,
      run: (credentials) => credentials.deleteProjectCredential(PROJECT_REF),
      approved: () => expect(passwords.has(`Supabase CLI/${PROJECT_REF}`)).toBe(false),
    },
  ];
  const holdKeychain = (method?: string) => {
    passwords.set("Supabase CLI/supabase", VALID_OAUTH_TOKEN);
    passwords.set(`Supabase CLI/${PROJECT_REF}`, "db-password");
    return (heldKeychainRead = {
      started: Promise.withResolvers<void>(),
      approved: Promise.withResolvers<void>(),
      method,
    });
  };

  for (const operation of operations) {
    it.effect(`names the dialog after 2 seconds, then finishes ${operation.name}`, () => {
      const held = holdKeychain();
      const out = mockOutput();
      return Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(operation.run(yield* CommandCredentials));
        yield* Effect.promise(() => held.started.promise);
        yield* TestClock.adjust("1999 millis");
        expect(out.stderrText).toBe("");
        yield* TestClock.adjust("1 millis");
        expect(out.stderrText).toBe(HINT);
        held.approved.resolve();
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
        operation.approved();
        expect(out.stdoutText).toBe("");
      }).pipe(Effect.provide(makeLayer({ platform: "darwin", output: out.layer })));
    });

    /* Holding only the delete proves the delete itself, not just its probe, takes the signal. */
    for (const method of operation.deletes ? [undefined, "deleteCredential"] : [undefined]) {
      const step = method === undefined ? operation.name : `the delete in ${operation.name}`;
      /* The native call may still land once approved, so assert the abort and no file fallback. */
      it.effect(`aborts ${step} on Ctrl-C without a file fallback`, () => {
        const held = holdKeychain(method);
        return Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(operation.run(yield* CommandCredentials));
          yield* Effect.promise(() => held.started.promise);
          yield* Fiber.interrupt(fiber);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
          expect(lastKeychainSignal?.aborted).toBe(true);
          const fs = yield* FileSystem.FileSystem;
          expect(yield* fs.exists(path.join(tempHome.current, ".supabase", "access-token"))).toBe(
            false,
          );
          held.approved.resolve();
        }).pipe(Effect.provide(makeLayer({ platform: "darwin" })));
      });
    }
  }
});
