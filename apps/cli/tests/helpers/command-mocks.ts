import { legacyProjectStateLayer } from "../../src/shared/config/legacy-project-state.layer.ts";

import * as Platform from "../../src/shared/runtime/platform.ts";
import {
  type ApiClient,
  makeApiClient,
  type SupabaseApiConfigError,
  type SupabaseApiError,
} from "@supabase/api/effect";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect";
import { PlatformError, SystemError } from "effect/PlatformError";
import type { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientRequestModule from "effect/http/HttpClientRequest";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as UrlParams from "effect/http/UrlParams";
import { afterEach, beforeEach } from "vitest";

import { ConfigEnvPins } from "./config-env-pins.ts";
import { CommandCredentials } from "../../src/auth/command-credentials.service.ts";
import { DbExecError } from "../../src/command-internal/db-connection.errors.ts";
import type {
  DbBatchStatement,
  DbSession,
} from "../../src/command-internal/db-connection.service.ts";
import {
  CredentialDeleteError,
  DeleteTokenError,
  InvalidAccessTokenError,
  NotLoggedInError,
} from "../../src/auth/errors.ts";
import { CommandPlatformApiFactory } from "../../src/auth/command-platform-api-factory.service.ts";
import { CommandPlatformApi } from "../../src/auth/command-platform-api.service.ts";
import {
  LoginApi,
  type LoginApiSessionResponse,
} from "../../src/commands/login/login-api.service.ts";
import { LoginCrypto } from "../../src/commands/login/login-crypto.service.ts";
import {
  LoginCryptoError,
  LoginDecryptError,
  LoginVerificationError,
} from "../../src/commands/login/login.errors.ts";
import { CommandSettings } from "../../src/config/command-settings.service.ts";
import { PGDATA_BASELINE_MARKER_NAME } from "../../src/command-internal/db-bootstrap/pgdata-snapshot.ts";
import { POSTGRES_DATA_DIR } from "../../src/command-internal/db-bootstrap/postgres.service.ts";
import { projectRefLayer } from "../../src/config/project-ref.layer.ts";
import { commandTargetLayer } from "../../src/shared/output/command-target.layer.ts";
import { LocalDockerEngine } from "../../src/command-internal/db-bootstrap/local-db-running.ts";
import { LinkedProjectCache } from "../../src/telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../src/telemetry/telemetry-state.service.ts";
import { CliArgs } from "../../src/shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../../src/shared/runtime/command-runtime.layer.ts";
import type { Stdin } from "../../src/shared/runtime/stdin.service.ts";
import { OutputFlag } from "../../src/command-internal/global-flags.ts";
import {
  type StackSelectorFlags,
  stackSelectorFlagsLayer,
} from "../../src/command-internal/stack-target.ts";
import type { Output } from "../../src/shared/output/output.service.ts";
import type { ProcessControl } from "../../src/shared/runtime/process-control.service.ts";
import type { RuntimeInfo } from "../../src/shared/runtime/runtime-info.service.ts";
import type { Tty } from "../../src/shared/runtime/tty.service.ts";
import { CliEnvNameSource } from "../../src/shared/config/cli-config-provider.layer.ts";
import { Analytics } from "../../src/shared/telemetry/analytics.service.ts";
import {
  mockAnalytics,
  mockProcessControl,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
  processEnvLayer,
} from "./mocks.ts";
import { EXEC_FAILED_STATE } from "./docker-health.ts";

const hostPath = Effect.runSync(Path.Path.pipe(Effect.provide(Platform.pathLayer)));

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeUnknownJson(value).pipe(Effect.orDie);

// Fixtures shared across every native-port integration test. Centralized so a change to the
// project-ref schema (e.g. updated length) only needs to update one constant.
export const VALID_REF = "abcdefghijklmnopqrst";

export const unverifiedTargetBanner = (ref: string = VALID_REF): string =>
  `Target: project ${ref}\n`;

export const VALID_TOKEN = "sbp_" + "a".repeat(40);
export const DEFAULT_API_URL = "https://api.supabase.com";
const DEFAULT_USER_AGENT = "SupabaseCLI/0.0.0-dev";

// No-op layers — drop-in for tests that don't assert on telemetry / cache state.
export const mockLinkedProjectCacheLayer = Layer.succeed(LinkedProjectCache, {
  cache: () => Effect.void,
});

/**
 * Hermetic default: the Engine probe never answers, so tests exercise their
 * mocked container-CLI spawner instead of dialing the machine's real Docker
 * socket. Direct-path tests provide their own definitive `LocalDockerEngine`.
 */
export const mockLocalDockerEngineUnavailableLayer = Layer.succeed(LocalDockerEngine, {
  inspectContainer: () => Effect.succeedNone,
});

export const mockTelemetryStateLayer = Layer.succeed(TelemetryState, {
  flush: Effect.void,
  stitchLogin: () => Effect.void,
  clearDistinctId: Effect.void,
  resetIdentity: Effect.void,
});

// Default CommandCredentials mock. `mockCommandSettings` defaults to an env-set
// access token, so handlers never hit the credentials fallback in tests — but
// the service still needs to be in the layer to satisfy the required-services
// signature. Save/delete die to surface accidental writes inside read-only
// handlers.
export const mockCommandCredentialsLayer = Layer.succeed(CommandCredentials, {
  getAccessToken: Effect.sync(() => Option.none()),
  saveAccessToken: () => Effect.die("unexpected credentials write in test"),
  deleteAccessToken: Effect.die("unexpected credentials delete in test"),
  deleteAllProjectCredentials: Effect.die("unexpected project-credential sweep in test"),
  deleteProjectCredential: () => Effect.die("unexpected project-credential delete in test"),
});

/**
 * Tracked `CommandCredentials` mock for `unlink` / `login` / `logout` tests.
 *
 * - `deleteProjectCredential` (unlink): records refs in `deletedRefs`; `deleteFails`
 *   makes it raise `CredentialDeleteError`.
 * - `saveAccessToken` (login): records the saved token in `savedToken`; `saveFails`
 *   raises `InvalidAccessTokenError` (the token-path "cannot save" branch).
 * - `deleteAccessToken` (logout): `deleteOutcome` selects success (`"ok"`),
 *   `NotLoggedInError` (`"notLoggedIn"`), or `DeleteTokenError`
 *   (`"deleteError"`).
 * - `deleteAllProjectCredentials` (logout): flips `deletedAll`.
 */
export function mockCommandCredentialsTracked(
  opts: {
    readonly deleteFails?: boolean;
    readonly saveFails?: boolean;
    readonly deleteOutcome?: "ok" | "notLoggedIn" | "deleteError";
  } = {},
): {
  readonly layer: Layer.Layer<CommandCredentials>;
  readonly deletedRefs: ReadonlyArray<string>;
  readonly savedToken: string | undefined;
  readonly deletedAll: boolean;
} {
  const deletedRefs: string[] = [];
  let savedToken: string | undefined;
  let deletedAll = false;

  const deleteAccessToken =
    opts.deleteOutcome === "notLoggedIn"
      ? Effect.fail(new NotLoggedInError({ message: "You were not logged in, nothing to do." }))
      : opts.deleteOutcome === "deleteError"
        ? Effect.fail(
            new DeleteTokenError({
              message: "failed to remove access token file: permission denied",
            }),
          )
        : Effect.void;

  const layer = Layer.succeed(CommandCredentials, {
    getAccessToken: Effect.sync(() => Option.none()),
    saveAccessToken: (token: string) =>
      opts.saveFails === true
        ? Effect.fail(
            new InvalidAccessTokenError({
              message: "Invalid access token format. Must be like `sbp_0102...1920`.",
            }),
          )
        : Effect.sync(() => {
            savedToken = token;
          }),
    deleteAccessToken,
    deleteAllProjectCredentials: Effect.sync(() => {
      deletedAll = true;
    }),
    deleteProjectCredential: (projectRef: string) =>
      Effect.gen(function* () {
        deletedRefs.push(projectRef);
        if (opts.deleteFails === true) {
          return yield* new CredentialDeleteError({
            message: "failed to delete project credential: permission denied",
          });
        }
        return true;
      }),
  });
  return {
    layer,
    get deletedRefs() {
      return deletedRefs;
    },
    get savedToken() {
      return savedToken;
    },
    get deletedAll() {
      return deletedAll;
    },
  };
}

// The crypto mock returns a dummy ECDH handle: the browser-flow integration tests never reach a
// real decrypt — the API mock supplies the ciphertext and the crypto mock returns the decrypted
// token.
export function mockLoginCrypto(
  opts: {
    readonly publicKeyHex?: string;
    readonly sessionId?: string;
    readonly tokenName?: string;
    readonly decryptedToken?: string;
    readonly decryptFails?: boolean;
    readonly keygenFails?: boolean;
  } = {},
): { readonly layer: Layer.Layer<LoginCrypto> } {
  const layer = Layer.succeed(LoginCrypto, {
    generateKeyPair: opts.keygenFails
      ? Effect.fail(new LoginCryptoError({ message: "cannot generate crypto keys: boom" }))
      : Effect.succeed({
          ecdh: {} as import("node:crypto").ECDH,
          publicKeyHex: opts.publicKeyHex ?? "04abcd",
          privateKeyHex: "0badc0de",
        }),
    restoreKeyPair: () => Effect.succeed({} as import("node:crypto").ECDH),
    generateSessionId: Effect.sync(() => opts.sessionId ?? "test-session-id"),
    defaultTokenName: Effect.sync(() => opts.tokenName ?? "cli_test@host_123"),
    decryptToken: () =>
      opts.decryptFails
        ? Effect.fail(
            new LoginDecryptError({
              message: "cannot decrypt access token: cipher: message authentication failed",
            }),
          )
        : Effect.succeed(opts.decryptedToken ?? VALID_TOKEN),
  });
  return { layer };
}

export function mockLoginApi(
  opts: {
    readonly sessionResponse?: Partial<LoginApiSessionResponse>;
    // Number of `fetchLoginSession` failures before it succeeds (drives the
    // verification retry loop).
    readonly failTimes?: number;
    readonly failure?: LoginVerificationError;
    // `gotrue_id` returned by `fetchGotrueId` (Some); `profileFails` returns None.
    readonly gotrueId?: string;
    readonly profileFails?: boolean;
  } = {},
): {
  readonly layer: Layer.Layer<LoginApi>;
  readonly loginCallCount: number;
  readonly gotrueCallCount: number;
} {
  let loginCallCount = 0;
  let gotrueCallCount = 0;
  const failTimes = opts.failTimes ?? 0;
  const session: LoginApiSessionResponse = {
    access_token: "656e6372797074656420746f6b656e",
    public_key: "04abcd",
    nonce: "0102030405060708090a0b0c",
    ...opts.sessionResponse,
  };
  const layer = Layer.succeed(LoginApi, {
    fetchLoginSession: () => {
      loginCallCount += 1;
      if (loginCallCount <= failTimes) {
        return Effect.fail(
          opts.failure ?? new LoginVerificationError({ message: "Error status 404: not found" }),
        );
      }
      return Effect.succeed(session);
    },
    fetchGotrueId: () => {
      gotrueCallCount += 1;
      if (opts.profileFails === true) return Effect.succeed(Option.none<string>());
      return Effect.succeedSome(opts.gotrueId ?? "gotrue-user-123");
    },
  });
  return {
    layer,
    get loginCallCount() {
      return loginCallCount;
    },
    get gotrueCallCount() {
      return gotrueCallCount;
    },
  };
}

// State-tracking factories, for asserting telemetry flushes and the linked-project cache fires
// after ref resolution.
export function mockTelemetryStateTracked(): {
  readonly layer: Layer.Layer<TelemetryState>;
  readonly flushed: boolean;
  /**
   * Number of `flush` calls — beyond the plain `flushed` boolean, this lets a test prove a
   * command's own `Effect.ensuring` finalizer fired once, even when its body calls an in-process
   * helper (e.g. `resetLocalDatabase`) that could double the count if it wrongly owned a second
   * finalizer.
   */
  readonly flushCount: number;
  readonly stitchedDistinctId: string | undefined;
  readonly clearedDistinctId: boolean;
  readonly identityReset: boolean;
} {
  let flushed = false;
  let flushCount = 0;
  let stitchedDistinctId: string | undefined;
  let clearedDistinctId = false;
  let identityReset = false;
  const layer = Layer.succeed(TelemetryState, {
    get flush() {
      return Effect.sync(() => {
        flushed = true;
        flushCount += 1;
      });
    },
    stitchLogin: (distinctId: string) =>
      Effect.sync(() => {
        stitchedDistinctId = distinctId;
      }),
    get clearDistinctId() {
      return Effect.sync(() => {
        clearedDistinctId = true;
      });
    },
    get resetIdentity() {
      return Effect.sync(() => {
        identityReset = true;
      });
    },
  });
  return {
    layer,
    get flushed() {
      return flushed;
    },
    get flushCount() {
      return flushCount;
    },
    get stitchedDistinctId() {
      return stitchedDistinctId;
    },
    get clearedDistinctId() {
      return clearedDistinctId;
    },
    get identityReset() {
      return identityReset;
    },
  };
}

export function mockLinkedProjectCacheTracked(onCache: Effect.Effect<void> = Effect.void): {
  readonly layer: Layer.Layer<LinkedProjectCache>;
  readonly cached: boolean;
  /** Number of `cache` calls — see {@link mockTelemetryStateTracked}'s own `flushCount`. */
  readonly cacheCount: number;
  readonly cachedRef: string | undefined;
  readonly cachedApiUrl: string | undefined;
  readonly cachedAccessToken: Option.Option<Redacted.Redacted<string>> | undefined;
} {
  let cached = false;
  let cacheCount = 0;
  let cachedRef: string | undefined;
  let cachedApiUrl: string | undefined;
  let cachedAccessToken: Option.Option<Redacted.Redacted<string>> | undefined;
  const layer = Layer.succeed(LinkedProjectCache, {
    cache: (
      ref: string,
      _workdir?: string,
      apiUrl?: string,
      accessToken?: Option.Option<Redacted.Redacted<string>>,
    ) =>
      Effect.sync(() => {
        cached = true;
        cacheCount += 1;
        cachedRef = ref;
        cachedApiUrl = apiUrl;
        cachedAccessToken = accessToken;
      }).pipe(Effect.andThen(onCache)),
  });
  return {
    layer,
    get cached() {
      return cached;
    },
    get cacheCount() {
      return cacheCount;
    },
    get cachedRef() {
      return cachedRef;
    },
    get cachedApiUrl() {
      return cachedApiUrl;
    },
    get cachedAccessToken() {
      return cachedAccessToken;
    },
  };
}

// Defaults match the common case (linked project, valid access token, supabase.com API URL).
// Tests override individual fields when they need to exercise alternative resolution paths.
export function mockCommandSettings(opts: {
  readonly workdir: string;
  readonly explicitWorkdir?: boolean;
  readonly workdirEnvValue?: string;
  readonly profile?: string;
  readonly profileEnvValue?: Option.Option<string>;
  readonly apiUrl?: string;
  readonly projectHost?: string;
  readonly poolerHost?: string;
  readonly dashboardUrl?: string;
  readonly profileSource?: "builtin" | "file";
  readonly accessToken?: Option.Option<Redacted.Redacted<string>>;
  readonly projectId?: Option.Option<string>;
  readonly userAgent?: string;
  readonly supabaseHome?: string;
  readonly githubToken?: Option.Option<Redacted.Redacted<string>>;
  readonly apiMaxRetries?: Option.Option<number>;
  /** The `--stack` the command was run with; none by default. */
  readonly stack?: string;
}): Layer.Layer<CommandSettings | StackSelectorFlags> {
  const settings = Layer.succeed(CommandSettings, {
    githubToken: opts.githubToken ?? Option.none(),
    profile: opts.profile ?? "supabase",
    profileEnvValue: opts.profileEnvValue ?? Option.none(),
    supabaseHome: opts.supabaseHome ?? hostPath.join(opts.workdir, ".supabase"),
    apiUrl: opts.apiUrl ?? DEFAULT_API_URL,
    projectHost: opts.projectHost ?? "supabase.co",
    poolerHost: opts.poolerHost ?? "supabase.com",
    dashboardUrl: opts.dashboardUrl ?? "https://supabase.com/dashboard",
    profileSource: opts.profileSource ?? "builtin",
    accessToken: opts.accessToken ?? Option.some(Redacted.make(VALID_TOKEN)),
    projectId: opts.projectId ?? Option.some(VALID_REF),
    workdir: opts.workdir,
    explicitWorkdir: opts.explicitWorkdir ?? false,
    workdirEnvValue:
      opts.workdirEnvValue === undefined ? Option.none() : Option.some(opts.workdirEnvValue),
    userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
    apiMaxRetries: opts.apiMaxRetries ?? Option.none(),
  });
  const selector = stackSelectorFlagsLayer({ stack: Option.fromNullishOr(opts.stack) });
  return Layer.mergeAll(settings, selector);
}

// Low-level building blocks for tests that need a custom `handler` in `mockCommandPlatformApi`.
export function jsonResponse(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

export function transportFailure(
  request: HttpClientRequest.HttpClientRequest,
  description = "ECONNREFUSED",
): HttpClientError.HttpClientError {
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description }),
  });
}

/**
 * Builds a real `HttpClientError` with a `StatusCodeError` reason for the
 * given status code. Useful for the direct-service mock when the handler under
 * test branches on `HttpClientError.isHttpClientError(cause)` + `cause.response.status`.
 */
export function statusCodeFailure(status: number): HttpClientError.HttpClientError {
  const request = HttpClientRequestModule.get("https://api.supabase.com/mock");
  const response = HttpClientResponse.fromWeb(
    request,
    new Response("", { status, headers: { "content-type": "application/json" } }),
  );
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({ request, response }),
  });
}

function makeHttpClientLayer(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
): Layer.Layer<HttpClient.HttpClient> {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

// Platform API factory — hybrid surface. Precedence (high → low): `network: "fail"` >
// `handler` > `byMethod` > `response`. `body` is JSON-decoded when the Uint8Array body parses;
// otherwise the raw decoded string is stored. Falsy bodies (no request body) record `undefined`.
export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  // Captured separately because Effect's HttpClient keeps `urlParams` on the
  // request struct and only merges it into the final URL inside the real
  // transport layer (`HttpClient.ts:747`). Tests that need to assert on
  // GET-style query parameters (e.g. `/v1/snippets?project_ref=…`) read this
  // serialized form instead of `url`.
  readonly urlParams: string;
  // Convenience: `url + "?" + urlParams` (or just `url` when there are none).
  // Use this when an assertion wants to check the path and query in one
  // string, mirroring what `curl -v` would print as the request line.
  readonly urlWithParams: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

export type ApiHandler = (
  request: HttpClientRequest.HttpClientRequest,
  recorded: RecordedRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

export interface MockCommandPlatformApiOpts {
  readonly response?: ApiResponse;
  readonly byMethod?: Partial<Record<HttpMethod, ApiResponse>>;
  readonly handler?: ApiHandler;
  readonly network?: "fail";
  readonly apiUrl?: string;
  readonly userAgent?: string;
  readonly accessToken?: string;
  readonly clientMaxRetries?: number;
}

export interface MockCommandPlatformApiResult {
  // `SupabaseApiConfigError` is the build-time validation error from `makeApiClient`;
  // it never actually triggers with the defaults this factory supplies, but the
  // type leaks through the Layer.effect signature.
  readonly layer: Layer.Layer<CommandPlatformApi, SupabaseApiConfigError>;
  // Same recording handler exposed as a standalone HttpClient layer so command
  // handlers that bypass the typed client (e.g. sso add/update preserving
  // arbitrary attribute_mapping keys) can hit `httpClient.execute(req)` while
  // still recording requests into the shared `requests` array.
  readonly httpClientLayer: Layer.Layer<HttpClient.HttpClient>;
  readonly requests: ReadonlyArray<RecordedRequest>;
  // Wraps `layer` in a `CommandPlatformApiFactory` for commands that switched
  // from yielding `CommandPlatformApi` directly to the lazy factory shape.
  readonly factoryLayer: Layer.Layer<CommandPlatformApiFactory>;
}

export function mockCommandPlatformApi(
  opts: MockCommandPlatformApiOpts = {},
): MockCommandPlatformApiResult {
  const requests: RecordedRequest[] = [];

  const handler = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      let body: unknown = undefined;
      if (request.body._tag === "Uint8Array") {
        const decoded = new TextDecoder().decode(request.body.body);
        body = yield* decodeJson(decoded).pipe(Effect.orElseSucceed(() => decoded));
      }
      const params = UrlParams.toString(request.urlParams);
      const recorded: RecordedRequest = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body,
        urlParams: params,
        urlWithParams: params === "" ? request.url : `${request.url}?${params}`,
      };
      requests.push(recorded);

      if (opts.network === "fail") {
        return yield* transportFailure(request);
      }
      if (opts.handler !== undefined) {
        return yield* opts.handler(request, recorded);
      }
      const methodResponse = opts.byMethod?.[request.method as HttpMethod];
      if (methodResponse !== undefined) {
        return jsonResponse(request, methodResponse.status, methodResponse.body);
      }
      if (opts.response !== undefined) {
        return jsonResponse(request, opts.response.status, opts.response.body);
      }
      // No response configured — emit a 200 with an empty body. Most tests
      // configure at least one response shape; this default keeps unconfigured
      // calls from hanging.
      return jsonResponse(request, 200, null);
    });

  const httpClientLayer = makeHttpClientLayer(handler);

  const layer = Layer.effect(
    CommandPlatformApi,
    // Retry backoff is covered in `@supabase/api`; stubbed failures must surface without waiting.
    makeApiClient(
      {
        baseUrl: opts.apiUrl ?? DEFAULT_API_URL,
        accessToken: opts.accessToken ?? VALID_TOKEN,
        userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
      },
      { retry: { maxRetries: opts.clientMaxRetries ?? 0 } },
    ),
  ).pipe(Layer.provide(httpClientLayer));

  const factoryLayer = Layer.succeed(CommandPlatformApiFactory, {
    make: CommandPlatformApi.pipe(Effect.provide(layer)),
  });

  return { layer, httpClientLayer, requests, factoryLayer };
}

// Direct-service mock for CommandPlatformApi. Bypasses the real API client's input/output schema
// validation by providing `CommandPlatformApi` via `Layer.succeed` directly. Use this when the
// API schema is too strict for the test scenario (e.g. the `branch_id_or_ref` oneOf union rejects
// 20-letter project refs because the UUID branch has no actual UUID pattern check) and the
// handler logic under test does not depend on the byte-exact wire format of requests/responses.
//
// The recorded `requests` array tracks `{ method, input }` for every call — both typed `v1.*`
// calls and raw-execute calls (keyed by the operation's `id`, e.g. `"v2GetProjectConfig"`), so a
// single array captures a whole mocked call sequence regardless of which surface issued it.
// Methods not present in `v1Stubs`/`raw` die at call time so missing wiring is loud and clear.
type V1Stubs = Partial<{
  readonly [K in keyof ApiClient["v1"]]: (
    input: Parameters<ApiClient["v1"][K]>[0],
  ) => Effect.Effect<unknown, unknown>;
}>;

export interface MockCommandPlatformApiServiceOpts {
  readonly v1?: V1Stubs;
  /**
   * Raw-execute stub responses keyed by operation id (e.g.
   * `"v2GetProjectConfig"`) — the CLI's one typed-but-lenient v2 read
   * goes through `executeRaw`, not `v2.*` (see the `v2Proxy` comment below).
   * `"fail"` simulates a transport failure (`transportFailure`);
   * otherwise the given `{ status, body }` is returned as a real
   * `HttpClientResponse`, exactly like `jsonResponse` would build for
   * the URL-routed mock. An operation id with no entry here dies at call
   * time, naming the operation, the same way an unmocked `v1.*` call does.
   */
  readonly raw?: Readonly<Record<string, ApiResponse | "fail">>;
}

export interface MockCommandPlatformApiServiceResult {
  readonly layer: Layer.Layer<CommandPlatformApi>;
  readonly requests: ReadonlyArray<{ readonly method: string; readonly input: unknown }>;
}

export function mockCommandPlatformApiService(
  opts: MockCommandPlatformApiServiceOpts = {},
): MockCommandPlatformApiServiceResult {
  const requests: Array<{ method: string; input: unknown }> = [];
  const stubs = opts.v1 ?? {};
  const rawStubs = opts.raw ?? {};

  const v1Proxy = new Proxy({} as ApiClient["v1"], {
    get(_target, prop: string) {
      return (input: unknown) =>
        Effect.gen(function* () {
          requests.push({ method: prop, input });
          const stub = (stubs as Record<string, unknown>)[prop] as
            | ((i: unknown) => Effect.Effect<unknown, SupabaseApiError>)
            | undefined;
          if (stub === undefined) {
            return yield* Effect.die(`Unmocked CommandPlatformApi.v1.${prop}`);
          }
          return yield* stub(input);
        });
    },
  });

  // No typed v2 operation has stub support here: the CLI's only v2 call (the
  // effective-project-config read) bypasses the typed `v2.*` surface for `executeRaw` (ADR 0019
  // rule 2 — the generated client's strict schema would reject the forward-compatible shapes the
  // read needs to tolerate), so any typed `v2.*` call from command code is a wiring bug.
  const v2Proxy = new Proxy({} as ApiClient["v2"], {
    get(_target, prop: string) {
      return () => Effect.die(`Unmocked CommandPlatformApi.v2.${prop}`);
    },
  });

  const executeRaw: ApiClient["executeRaw"] = (definition, input) =>
    Effect.gen(function* () {
      requests.push({ method: definition.id, input });
      const stub = rawStubs[definition.id];
      if (stub === undefined) {
        return yield* Effect.die(`Unmocked CommandPlatformApi.executeRaw.${definition.id}`);
      }
      const request = HttpClientRequestModule.get(
        `https://api.supabase.com/mock-raw/${definition.id}`,
      );
      if (stub === "fail") {
        return yield* transportFailure(request);
      }
      return jsonResponse(request, stub.status, stub.body);
    });

  const layer = Layer.succeed(CommandPlatformApi, { v1: v1Proxy, v2: v2Proxy, executeRaw });

  return { layer, requests };
}

/**
 * A `DbSession.execBatch` fake for mocks that only model statement-level
 * behavior: it replays a batch's operations one at a time through the mock's own
 * `exec` (no params) / `query` (params) fakes, and attaches the failing
 * statement's index the way the real driver does. Mocks stay free of batch
 * protocol details while `execs`/`queries` recordings and per-suite failure
 * injection keep working for batched migration files.
 */
export function sequentialExecBatch(
  session: Pick<DbSession, "exec" | "query">,
): (statements: ReadonlyArray<DbBatchStatement>) => Effect.Effect<void, DbExecError> {
  return (statements) =>
    Effect.forEach(statements, ({ sql, params }, index) =>
      (params === undefined ? session.exec(sql) : session.query(sql, params)).pipe(
        Effect.asVoid,
        Effect.mapError((cause) =>
          cause.statementIndex !== undefined
            ? cause
            : new DbExecError({
                message: cause.message,
                ...(cause.code === undefined ? {} : { code: cause.code }),
                ...(cause.detail === undefined ? {} : { detail: cause.detail }),
                ...(cause.position === undefined ? {} : { position: cause.position }),
                statementIndex: index,
              }),
        ),
      ),
    ).pipe(Effect.asVoid);
}

// Calls vitest beforeEach/afterEach internally, so the helper must be invoked at module scope
// (or inside the surrounding `describe`). Accessing `.current` outside a test throws.
export function useTempWorkdir(prefix = "supabase-test-"): {
  readonly current: string;
} {
  let root: string | undefined;
  beforeEach(() =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      root = yield* fs.makeTempDirectory({ prefix });
    }).pipe(
      /* A host failure rejects the hook with the raw host error. */
      Effect.catch((error) => Effect.die(error.cause ?? error)),
      Effect.provide(Platform.fileSystemLayer),
      Effect.runPromise,
    ),
  );
  afterEach(() =>
    Effect.gen(function* () {
      if (root !== undefined) {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(root, { recursive: true, force: true });
        root = undefined;
      }
    }).pipe(
      Effect.catch((error) => Effect.die(error.cause ?? error)),
      Effect.provide(Platform.fileSystemLayer),
      Effect.runPromise,
    ),
  );
  return {
    get current() {
      if (root === undefined) {
        throw new Error(
          "useTempWorkdir().current accessed outside an active test — call it inside it.live(...) or it(...)",
        );
      }
      return root;
    },
  };
}

/* Sets or unsets `name` in `env` and returns the value it replaced. */
function setEnvVar(env: NodeJS.ProcessEnv, name: string, value: string | undefined) {
  const previous = env[name];
  if (value === undefined) delete env[name];
  else env[name] = value;
  return previous;
}

/**
 * Sets `name` to `value` (or unsets it when `value` is `undefined`) for the duration of `body`,
 * restoring whatever was there before — including a surrounding
 * {@link useShadowCacheDisabled} pin, so a cache-subject test can opt back in. A set value is
 * also pinned for the `Config` reads inside `body` (see {@link withConfigEnv}).
 */
export const withEnvVar = <A, E, R>(
  name: string,
  value: string | undefined,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => setEnvVar(process.env, name, value)),
    () =>
      value === undefined
        ? withoutConfigEnvPin(name, body)
        : withConfigEnv({ [name]: value }, body),
    (previous) =>
      Effect.sync(() => {
        setEnvVar(process.env, name, previous);
      }),
  );

/**
 * Pins `values` for the `Config` reads inside `body`, ahead of the ambient provider. Use it
 * instead of {@link withEnvVar} for code that reads through `Config`: without a provided
 * `ConfigProvider`, Effect's default one snapshots `process.env` on first use, so later
 * `process.env` edits are invisible. Pin an empty string to shadow an ambient value. A layer
 * inside `body` that installs its own `ConfigProvider` (`processEnvLayer`,
 * `isolatedHomeLayer`) replaces the pin, so provide such a layer around the
 * `withConfigEnv(...)` call instead.
 */
export const withConfigEnv = <A, E, R>(
  values: Readonly<Record<string, string>>,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.zip(Effect.service(ConfigEnvPins), Effect.service(CliEnvNameSource)).pipe(
    Effect.flatMap(([pins, inheritedNames]) =>
      body.pipe(
        Effect.provideService(ConfigEnvPins, { ...pins, ...values }),
        Effect.provideService(CliEnvNameSource, () => [
          ...inheritedNames(),
          ...Object.keys(values),
        ]),
        Effect.provide(
          ConfigProvider.layerAdd(
            ConfigProvider.fromEnvRecord(values, { preserveEmptyStrings: true }),
            { asPrimary: true },
          ),
        ),
      ),
    ),
  );

const withoutConfigEnvPin = <A, E, R>(
  name: string,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.service(ConfigEnvPins), (pins) => {
    const { [name]: _removed, ...rest } = pins;
    return Effect.provideService(body, ConfigEnvPins, rest);
  });

/**
 * Hides every ambient env var from the `Config` reads in `body`; `process.env` is untouched.
 * Where `loadLocalProjectContext` also reads `process.env` as its `baseEnv`, pair it with
 * `withEnvVar(name, undefined, ...)` so neither source sees the shell value.
 */
export const withEmptyConfigEnv = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(
    body,
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({}, { preserveEmptyStrings: true }),
  );

/**
 * Pins `SUPABASE_SHADOW_CACHE=0` under the layer it is merged into so the default-ON cache
 * cannot flip mocked-spawner suites onto the cache path. Merge into the file's setup layer.
 * A test that replaces the whole `ConfigProvider` inside it drops the pin, so such a provider
 * must carry `SUPABASE_SHADOW_CACHE: "0"` itself. Cache-subject tests opt back in with
 * {@link withConfigEnv} inside that layer.
 */
export const shadowCacheDisabledLayer = ConfigProvider.layerAdd(
  ConfigProvider.fromEnvRecord({ SUPABASE_SHADOW_CACHE: "0" }, { preserveEmptyStrings: true }),
  { asPrimary: true },
);

/**
 * Ambient isolation for tests that construct the real `commandSettingsLayer` /
 * `commandCredentialsLayer` (directly or inside a command runtime layer) against
 * a real filesystem. Those layers read `<homeDir>/.supabase/profile` and
 * `<homeDir>/.supabase/access-token`, resolving `SUPABASE_HOME` /
 * `SUPABASE_PROFILE` from the raw process env — so both the home directory and
 * the env must be pinned or stale files and ambient variables on the host
 * machine leak into the test.
 *
 * Point `homeDir` at a per-test temp dir (see {@link useTempWorkdir});
 * `env` replaces the entire ambient env for the layer's lifetime, so list every
 * variable the test needs (e.g. `SUPABASE_ACCESS_TOKEN`, `SUPABASE_NO_KEYRING`).
 */
export function isolatedHomeLayer(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Layer.Layer<RuntimeInfo> {
  return Layer.mergeAll(mockRuntimeInfo({ homeDir }), processEnvLayer(env));
}

// Wraps the real `NodeServices` `FileSystem` and fails a chosen `writeFileString` with a `PlatformError`,
// so cleanup-on-failure paths (e.g. the pg-delta multi-file migration writer) can be exercised
// deterministically. Every other call delegates to the real filesystem, so config reads/earlier
// writes behave normally. Merge this after `Platform.layer` (last-wins) so it overrides only
// `FileSystem`; `Path` still comes from `NodeServices`.
export function failWriteStringOnNthCallFsLayer(
  failOnCall: number,
): Layer.Layer<FileSystem.FileSystem> {
  return failWriteStringFsLayer((_, calls) => calls === failOnCall);
}

/**
 * Same as {@link failWriteStringOnNthCallFsLayer}, but fails the first
 * `writeFileString` whose path matches `match`. Prefer this when earlier
 * setup writes (shadow SQL, branch markers) make a fixed call index brittle.
 */
export function failWriteStringMatchingFsLayer(
  match: (path: string) => boolean,
): Layer.Layer<FileSystem.FileSystem> {
  return failWriteStringFsLayer((path) => match(path));
}

function failWriteStringFsLayer(
  shouldFail: (path: string, calls: number) => boolean,
): Layer.Layer<FileSystem.FileSystem> {
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) => {
      let calls = 0;
      return FileSystem.FileSystem.of({
        ...real,
        writeFileString: (path, data, options) => {
          calls += 1;
          if (shouldFail(path, calls)) {
            return Effect.fail(
              new PlatformError(
                new SystemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  pathOrDescriptor: path,
                  description: "simulated write failure",
                }),
              ),
            );
          }
          return real.writeFileString(path, data, options);
        },
      });
    }),
  ).pipe(Layer.provide(Platform.layer));
}

// Shadow-database container-CLI spawner, shared by `db diff`/`db pull`'s native
// shadow-provisioning integration tests.

/** The shadow container's fake id — used both as `docker create`'s stdout and the `dbHost` `.slice(0, 12)` derives from. */
export const FAKE_SHADOW_CONTAINER_ID = "abc123456789shadow0".padEnd(64, "0").slice(0, 64);

/** Inspect JSON for a healthy container. */
const SHADOW_HEALTHY_STATE = '{"Running":true,"Status":"running","Health":{"Status":"healthy"}}';

/**
 * Fakes every `docker`/`podman` subprocess call the native shadow-provisioning path issues:
 * `buildLocalDbContainerInputs`'s image-cache check, `createShadowDatabase`'s network-create +
 * container create/start, `waitForPostgresReady`'s container inspect, and
 * `removeShadowDatabase`'s cleanup. Both callers only ever create one (shadow) container, never
 * named.
 *
 * `execFailedHealth` (default `false`) makes every `container inspect` report the health state of a
 * host where Docker cannot `docker exec` a HEALTHCHECK (`EXEC_FAILED_STATE`) instead of `"healthy"`.
 *
 * `failCreate`/`failRemove` (both default `false`) make `docker create`/`docker rm` exit
 * non-zero instead.
 *
 * `dbNotRunning`/`dbInspectFailsWith` fake the separate `docker container inspect
 * supabase_db_<projectId>` probe `isLocalDbRunning` issues before `--use-pgadmin` provisions
 * anything — distinguished from the shadow's own `container inspect <64-hex-id>` health probe by
 * the target id's `supabase_db_` prefix, so both options leave the shadow's own health check on
 * its normal path. `dbNotRunning` reports Docker's "container doesn't
 * exist" shape (`isContainerNotFoundMessage`); mutually exclusive with `dbInspectFailsWith`,
 * which instead reports a daemon-unreachable failure (`isDockerDaemonUnreachable`) with the given
 * stderr text — enforced below (a test that sets both throws immediately, rather than one option
 * silently winning).
 *
 * `dbInspectImage` makes the same `supabase_db_`-prefixed inspect report a `Config.Image` value
 * instead, for `ensureLocalPostgresImageCurrent`'s stale-image guard, which reads that field from
 * the same call `isLocalDbRunning` only checks the exit code of.
 */
export function mockShadowContainerCliSpawner(
  opts: {
    readonly execFailedHealth?: boolean;
    readonly failCreate?: boolean;
    readonly failRemove?: boolean;
    readonly dbNotRunning?: boolean;
    readonly dbInspectFailsWith?: string;
    readonly dbInspectImage?: string;
  } = {},
): {
  readonly layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly spawned: ReadonlyArray<{ readonly args: ReadonlyArray<string> }>;
} {
  if (opts.dbNotRunning === true && opts.dbInspectFailsWith !== undefined) {
    throw new Error(
      "mockShadowContainerCliSpawner: dbNotRunning and dbInspectFailsWith are mutually exclusive",
    );
  }
  const execFailedHealth = opts.execFailedHealth ?? false;
  const failCreate = opts.failCreate ?? false;
  const failRemove = opts.failRemove ?? false;
  const spawned: Array<{ readonly args: ReadonlyArray<string> }> = [];
  const encoder = new TextEncoder();

  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
        spawned.push({ args });
        if (command._tag !== "StandardCommand") {
          return yield* new PlatformError(
            new SystemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "spawn failed",
            }),
          );
        }
        const isLocalDbInspect =
          args[0] === "container" &&
          args[1] === "inspect" &&
          (args[2] ?? "").startsWith("supabase_db_");
        if (
          isLocalDbInspect &&
          (opts.dbNotRunning === true || opts.dbInspectFailsWith !== undefined)
        ) {
          const stderrText =
            opts.dbInspectFailsWith ?? `Error response from daemon: No such container: ${args[2]}`;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(7000 + spawned.length),
            stdout: Stream.empty,
            stderr: Stream.fromIterable([encoder.encode(stderrText)]),
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            exitStatus: Effect.succeed({
              _tag: "Exited" as const,
              code: ChildProcessSpawner.ExitCode(1),
            }),
            isRunning: Effect.succeed(false),
            stdin: Sink.drain,
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }
        if (isLocalDbInspect && opts.dbInspectImage !== undefined) {
          const inspectJson = yield* encodeJson([{ Config: { Image: opts.dbInspectImage } }]);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(7000 + spawned.length),
            stdout: Stream.fromIterable([encoder.encode(inspectJson)]),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited" as const,
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            stdin: Sink.drain,
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }
        let stdoutLines: ReadonlyArray<string> = [];
        let stderrLines: ReadonlyArray<string> = [];
        let exitCode = 0;
        if (args[0] === "create") {
          if (failCreate) {
            exitCode = 1;
            stderrLines = ["network error"];
          } else {
            stdoutLines = [FAKE_SHADOW_CONTAINER_ID];
          }
        } else if (args[0] === "container" && args[1] === "inspect") {
          stdoutLines = [execFailedHealth ? EXEC_FAILED_STATE : SHADOW_HEALTHY_STATE];
        } else if (args[0] === "rm") {
          if (failRemove) {
            exitCode = 1;
            stderrLines = ["boom removing container"];
          }
        }
        // "image inspect", "network create", "start" (and "rm -f -v" when not `failRemove`)
        // all succeed with no output.
        const stdoutBytes = stdoutLines.map((line) => encoder.encode(`${line}\n`));
        const stderrBytes = stderrLines.map((line) => encoder.encode(`${line}\n`));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(7000 + spawned.length),
          stdout: Stream.fromIterable(stdoutBytes),
          stderr: Stream.fromIterable(stderrBytes),
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited" as const,
            code: ChildProcessSpawner.ExitCode(exitCode),
          }),
          isRunning: Effect.succeed(false),
          stdin: Sink.drain,
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );

  return { layer, spawned };
}

// A minimal, stateful Docker model — the shadow baseline cache's round trip (`docker stop` ->
// `docker cp - <id>:PGDATA` (the baseline stamp) -> `docker cp <id>:PGDATA -` -> `docker start`,
// and the warm `docker cp - <id>:<pgdata parent>` restore) really moves bytes, which
// `mockShadowContainerCliSpawner` above does not model.

/**
 * A real (if tiny) POSIX tar, byte for byte — `validatePgDataArchive`
 * (`db-bootstrap/pgdata-snapshot.ts`) walks the header stream and checksum-validates every block
 * before a warm restore, so the fake export has to be a genuine archive rather than a stand-in
 * string. Every byte stays ASCII (padding is NUL), which is why the spawner's `TextEncoder` and
 * the tests' `readFileString` round-trip it unchanged.
 */
const fakeTarBlock = (fields: ReadonlyArray<readonly [number, string]>): string => {
  const block = Array.from({ length: 512 }, () => "\0");
  for (const [offset, text] of fields) {
    for (let index = 0; index < text.length; index += 1) {
      block[offset + index] = text[index] ?? "\0";
    }
  }
  return block.join("");
};

const fakeTarOctal = (value: number, width: number) =>
  `${value.toString(8).padStart(width, "0")}\0`;

/** One ustar member: a checksummed 512-byte header plus its NUL-padded content blocks. */
const fakeTarEntry = (name: string, content: string, typeFlag: "0" | "5"): string => {
  const header = fakeTarBlock([
    [0, name],
    [100, fakeTarOctal(typeFlag === "5" ? 0o755 : 0o600, 7)],
    [108, fakeTarOctal(0, 7)],
    [116, fakeTarOctal(0, 7)],
    [124, fakeTarOctal(content.length, 11)],
    [136, fakeTarOctal(0, 11)],
    // The checksum is computed over the header with this field read as 8 spaces.
    [148, "        "],
    [156, typeFlag],
    [257, "ustar\0"],
    [263, "00"],
  ]);
  let checksum = 0;
  for (let index = 0; index < header.length; index += 1) checksum += header.charCodeAt(index);
  const padding = "\0".repeat((512 - (content.length % 512)) % 512);
  return `${header.slice(0, 148)}${fakeTarOctal(checksum, 6)} ${header.slice(156)}${content}${padding}`;
};

/** Tar's end-of-archive marker: two all-zero blocks. */
const FAKE_TAR_END = "\0".repeat(1024);

/**
 * What the fake `docker cp <id>:PGDATA -` emits for a container the export path has not stamped —
 * a real cluster (`data/` + `data/PG_VERSION`) and nothing more. Stands in both for a hand-placed
 * bare PGDATA archive and for a snapshot taken before the platform baseline ran: it restores,
 * starts, and answers, so only the missing marker tells it apart from a usable baseline.
 */
export const FAKE_UNSTAMPED_PGDATA_TAR = `${fakeTarEntry("data/", "", "5")}${fakeTarEntry("data/PG_VERSION", "17\n", "0")}${FAKE_TAR_END}`;

/**
 * The bytes the fake `docker cp <id>:PGDATA -` emits once the export path has stamped the
 * container — stands in for a real ~90MB PGDATA tar, with the same top-level `data/` member,
 * `data/PG_VERSION` cluster file, and `data/SUPABASE_BASELINE` marker a real export carries.
 *
 * `markerContent` is whatever the export actually stamped, carried through rather than fixed: the
 * marker binds a snapshot to its cache key, so a fake that always emitted the same marker would
 * make every key-binding assertion pass vacuously — a production regression stamping the wrong key
 * (or a fixed one) has to show up as a warm-path mismatch here too.
 */
export const fakePgDataTar = (markerContent: string): string =>
  `${fakeTarEntry("data/", "", "5")}${fakeTarEntry("data/PG_VERSION", "17\n", "0")}${fakeTarEntry("data/SUPABASE_BASELINE", markerContent, "0")}${FAKE_TAR_END}`;

/**
 * The `SUPABASE_BASELINE` member's content inside a `docker cp - <id>:<PGDATA>` stamp payload — a
 * plain 512-block walk over the archive `pgDataBaselineMarkerTar` built, so the fake export
 * below can carry the real stamp forward. `undefined` when the payload has no such member, which
 * is the fake's "this container was never really stamped" signal.
 */
const fakeStampedMarkerContent = (stamp: string): string | undefined => {
  let offset = 0;
  while (offset + 512 <= stamp.length) {
    const header = stamp.slice(offset, offset + 512);
    offset += 512;
    const name = (header.slice(0, 100).split("\0")[0] ?? "").replace(/^\.\//u, "");
    if (name.length === 0) return undefined; // the end-of-archive marker
    const size = Number.parseInt((header.slice(124, 136).split("\0")[0] ?? "").trim(), 8);
    if (!Number.isInteger(size) || size < 0) return undefined;
    if (name === PGDATA_BASELINE_MARKER_NAME) return stamp.slice(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
  }
  return undefined;
};

/**
 * A syntactically valid tar carrying no members at all — what a replaced or truncated cache
 * artifact looks like to `docker cp -`, which extracts it happily and lets the entrypoint `initdb`
 * a fresh cluster over the top. The pre-restore marker check is what catches it.
 */
export const FAKE_EMPTY_TAR = FAKE_TAR_END;

interface FakeContainer {
  readonly labels: Readonly<Record<string, string>>;
  readonly autoRemove: boolean;
  running: boolean;
  /** Whether this container has ever been `docker start`ed — distinguishes a RE-start for `failRestart`. */
  everStarted?: boolean;
  /** What a previous `docker cp - <id>:<path>` unpacked into this container, if anything. */
  restored: string | undefined;
  /**
   * What a `docker cp - <id>:<PGDATA>` delivered — the export path's baseline stamp. Its presence
   * is what makes the fake's copy-OUT emit a marked archive, so a production regression that stops
   * stamping publishes {@link FAKE_UNSTAMPED_PGDATA_TAR} and every warm-path test notices.
   */
  stamp: string | undefined;
}

/**
 * Every `docker` call a shadow provision issues, backed by ONE stateful container table:
 * `create`/`start`/`stop`/`rm` mutate it, and `docker cp` really carries bytes in and out. Use
 * this instead of {@link mockShadowContainerCliSpawner} whenever the shadow BASELINE CACHE
 * is enabled for the test — the cold export's stop/copy-out/start round trip and the warm
 * restore's copy-in have no meaning against a stateless spawner, and a failed export is
 * fail-open (a warning, no tar), so a stateless fake makes cache assertions pass vacuously.
 *
 * `container inspect supabase_db_<projectId>` reports "no such container" here (the table only
 * holds shadows), i.e. the local stack is DOWN — fine for every non-`--use-pgadmin` path, which
 * never issues that probe.
 */
export function mockDockerDaemonCliSpawner(
  opts: {
    readonly failStart?: boolean;
    /** Fails only RE-starts (a `docker start` after the container has already run once) — the cold export's revive step. */
    readonly failRestart?: boolean;
    readonly failCopyOut?: boolean;
    readonly failCopyIn?: boolean;
    /** Fails the export path's baseline stamp (`docker cp - <id>:<PGDATA>`) only. */
    readonly failStamp?: boolean;
  } = {},
) {
  const containers = new Map<string, FakeContainer>();
  const spawned: Array<ReadonlyArray<string>> = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let nextId = 0;

  /**
   * Drains a `Stream` passed as a command's `stdin` into a string, the way the real
   * `NodeChildProcessSpawner` runs a user-supplied stdin stream into the child's stdin sink — a
   * fake that ignored it would never notice the restore tar was not actually delivered.
   */
  const readStdin = Effect.fnUntraced(function* (command: ChildProcess.Command) {
    const configured = command._tag === "StandardCommand" ? command.options.stdin : undefined;
    // A caller may pass either a bare `CommandInput` or a `StdinConfig` wrapping one.
    const input = Stream.isStream(configured)
      ? configured
      : Predicate.hasProperty(configured, "stream")
        ? configured.stream
        : undefined;
    if (!Stream.isStream(input)) return "";
    return yield* Stream.runFold(
      input,
      () => "",
      (text: string, chunk) => text + decoder.decode(chunk as Uint8Array, { stream: true }),
    ).pipe(Effect.orElseSucceed(() => ""));
  });

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
      spawned.push(args);

      let exitCode = 0;
      let stdout = "";
      let stderr = "";

      if (args[0] === "network" && args[1] === "inspect") {
        exitCode = 1;
      } else if (args[0] === "create") {
        nextId += 1;
        const id = `shadowcontainer${String(nextId).padStart(2, "0")}`.padEnd(64, "0");
        const labels: Record<string, string> = {};
        for (let index = 0; index < args.length; index += 1) {
          if (args[index] !== "--label") continue;
          const [key = "", ...rest] = (args[index + 1] ?? "").split("=");
          labels[key] = rest.join("=");
        }
        containers.set(id, {
          labels,
          autoRemove: args.includes("--rm"),
          running: false,
          restored: undefined,
          stamp: undefined,
        });
        stdout = id;
      } else if (args[0] === "start") {
        const container = containers.get(args[1] ?? "");
        if (
          opts.failStart === true ||
          container === undefined ||
          (opts.failRestart === true && container.everStarted)
        ) {
          exitCode = 1;
        } else {
          container.running = true;
          container.everStarted = true;
        }
      } else if (args[0] === "stop") {
        const id = args[1] ?? "";
        const container = containers.get(id);
        if (container === undefined) exitCode = 1;
        else {
          container.running = false;
          // Docker destroys an `--rm` container the moment it exits, `docker stop` included —
          // which is why the cold export path drops `--rm`.
          if (container.autoRemove) containers.delete(id);
        }
      } else if (args[0] === "rm") {
        containers.delete(args[args.length - 1] ?? "");
      } else if (args[0] === "cp" && args[1] === "-") {
        // Three different stdin copies share this form, so each failure switch has to pick out
        // exactly one: the pgsodium root key goes to `<id>:/`, the export path's baseline stamp to
        // `<id>:<PGDATA>`, and the warm restore to `<id>:<pgdata parent>`. Otherwise a warm
        // fallback test would kill the root-key copy and never reach the archive.
        const [id = "", containerPath = ""] = (args[2] ?? "").split(":");
        const container = containers.get(id);
        const received = yield* readStdin(command);
        const isSecret = containerPath === "" || containerPath === "/";
        const isStamp = containerPath === POSTGRES_DATA_DIR;
        const failed =
          (isStamp && opts.failStamp === true) ||
          (!isSecret && !isStamp && opts.failCopyIn === true);
        if (container === undefined || failed) {
          exitCode = 1;
          stderr = "no such container";
        } else if (isStamp) {
          container.stamp = received;
        } else if (!isSecret) {
          container.restored = `${containerPath}::${received}`;
        }
      } else if (args[0] === "cp" && args[2] === "-") {
        // Export: `docker cp <id>:<containerPath> -`, tar on stdout. What comes out depends on
        // whether the container was stamped first — that is the whole point of the marker.
        const [id = ""] = (args[1] ?? "").split(":");
        const container = containers.get(id);
        if (opts.failCopyOut === true || container === undefined) {
          exitCode = 1;
          stderr = "no such container";
        } else {
          // The marker the stamp really delivered rides along into the exported archive; a
          // container that was never stamped (or whose stamp carried no marker member) exports the
          // bare cluster the warm path must reject.
          const marker =
            container.stamp === undefined ? undefined : fakeStampedMarkerContent(container.stamp);
          stdout = marker === undefined ? FAKE_UNSTAMPED_PGDATA_TAR : fakePgDataTar(marker);
        }
      } else if (args[0] === "container" && args[1] === "inspect") {
        const container = containers.get(args[2] ?? "");
        exitCode = container === undefined ? 1 : 0;
        stdout =
          container === undefined
            ? ""
            : yield* encodeJson({
                Running: container.running,
                Status: container.running ? "running" : "exited",
                Health: { Status: "healthy" },
              });
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        // `docker cp … -` writes the raw archive, every other call a trailing newline.
        stdout: Stream.fromIterable(stdout.length > 0 ? [encoder.encode(stdout)] : []),
        stderr: Stream.fromIterable(stderr.length > 0 ? [encoder.encode(stderr)] : []),
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited" as const,
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        stdin: Sink.drain,
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  /**
   * One readable label per Docker call, so a test can assert the sequence of meaningful steps
   * rather than raw argv. `cp` is split four ways because the shadow issues four different copies:
   * the pgsodium root key every shadow gets (`cp-secret`, `container-lifecycle.ts`), the baseline
   * marker stamped into PGDATA just before an export (`cp-stamp`), the baseline export (`cp-out`),
   * and the baseline restore (`cp-in`).
   */
  const stepOf = (args: ReadonlyArray<string>): string => {
    if (args[0] === "network") return "network";
    if (args[0] === "container" && args[1] === "inspect") return "inspect";
    if (args[0] === "cp") {
      if (args[1] === "-") {
        const dest = args[2] ?? "";
        const containerPath = dest.slice(dest.indexOf(":") + 1);
        if (containerPath === "" || containerPath === "/") return "cp-secret";
        return containerPath === POSTGRES_DATA_DIR ? "cp-stamp" : "cp-in";
      }
      if (args[2] === "-") return "cp-out";
      return "cp-secret";
    }
    return args[0] ?? "";
  };

  return {
    /** Ready to merge into a test runtime; `spawner` is the bare handler for direct callers. */
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    spawner,
    spawned,
    containers,
    /** Every argv whose first token is `verb` (`create`/`rm`/`stop`/`start`/`cp`). */
    calls: (verb: string) => spawned.filter((args) => args[0] === verb),
    /** Every argv classified as `step` — see {@link stepOf}. */
    stepCalls: (step: string) => spawned.filter((args) => stepOf(args) === step),
    /** The full step sequence, with the `network` bookkeeping calls dropped as noise. */
    steps: () => spawned.map(stepOf).filter((step) => step !== "network"),
    ids: () => [...containers.keys()],
  };
}

// Bundles the entire Layer.mergeAll(...) graph that every native-port integration test
// re-builds, including the easy-to-mis-wire `projectRefLayer.pipe(Layer.provide(...))` subgraph —
// `Layer.provide` does not share to siblings inside `Layer.mergeAll`, so centralizing the
// subgraph here removes a recurring footgun.
type OutputFlagValue = "env" | "pretty" | "json" | "toml" | "yaml" | "table" | "csv";

export interface BuildTestRuntimeOpts {
  readonly out: { readonly layer: Layer.Layer<Output> };
  // `Layer.Layer<CommandPlatformApi, SupabaseApiConfigError>` from
  // `mockCommandPlatformApi`; the error channel never fires in practice but
  // its presence here keeps callers from needing an `as` cast.
  readonly api: {
    readonly layer: Layer.Layer<CommandPlatformApi, SupabaseApiConfigError>;
    readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  };
  readonly cliSettings: Layer.Layer<CommandSettings>;
  readonly tty?: Layer.Layer<Tty>;
  /**
   * `Stdin` for prompts routed through `promptYesNo` (piped-answer reads on
   * a non-TTY). Defaults to a non-TTY stdin with no
   * piped input, i.e. every bounded read times out.
   */
  readonly stdin?: Layer.Layer<Stdin>;
  readonly processControl?: { readonly layer: Layer.Layer<ProcessControl> };
  readonly runtimeInfo?: Layer.Layer<RuntimeInfo>;
  readonly telemetry?: Layer.Layer<TelemetryState>;
  readonly linkedProjectCache?: Layer.Layer<LinkedProjectCache>;
  readonly analytics?: { readonly layer: Layer.Layer<Analytics> };
  readonly outputFlag?: Option.Option<OutputFlagValue>;
  /** Raw argv seen by the handler (e.g. to exercise an explicit `--yes=false`). */
  readonly cliArgs?: ReadonlyArray<string>;
  readonly commandPath?: ReadonlyArray<string>;
  /** Replaces the Bun `FileSystem` every service in the runtime reads and writes through. */
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
}

export function buildTestRuntime(opts: BuildTestRuntimeOpts) {
  const tty = opts.tty ?? mockTty({ stdinIsTty: false, stdoutIsTty: false });
  const stdin = opts.stdin ?? mockStdin(false);
  const processControl = (opts.processControl ?? mockProcessControl()).layer;
  const runtimeInfo = opts.runtimeInfo ?? mockRuntimeInfo();
  const telemetry = opts.telemetry ?? mockTelemetryStateLayer;
  const linkedProjectCache = opts.linkedProjectCache ?? mockLinkedProjectCacheLayer;
  const analytics = (opts.analytics ?? mockAnalytics()).layer;
  const outputFlag = opts.outputFlag ?? Option.none<OutputFlagValue>();
  const httpClient = opts.api.httpClientLayer;
  const platform =
    opts.fileSystem === undefined
      ? Layer.merge(Platform.layer, Platform.cryptoLayer)
      : Layer.mergeAll(Platform.layer, Platform.cryptoLayer, opts.fileSystem);

  // When the caller doesn't expose an HttpClient layer, use a stub that fails
  // loudly if any code path tries to consume it. Always wiring HttpClient at
  // the top level keeps the layer's exported services stable for type-checking
  // (otherwise the conditional branch confuses TS-side inference).
  const noopHttpClient = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() =>
      Effect.die("unexpected HttpClient.execute() in test runtime — pass api.httpClientLayer"),
    ),
  );

  const topLevelFactory = Layer.succeed(CommandPlatformApiFactory, {
    make: CommandPlatformApi.pipe(Effect.provide(opts.api.layer)),
  });
  const commandTarget = commandTargetLayer.pipe(Layer.provide(opts.out.layer));

  return Layer.mergeAll(
    opts.out.layer,
    commandTarget,
    opts.api.layer,
    topLevelFactory,
    opts.cliSettings,
    tty,
    stdin,
    processControl,
    runtimeInfo,
    projectRefLayer.pipe(
      Layer.provide(
        Layer.succeed(CommandPlatformApiFactory, {
          make: CommandPlatformApi.pipe(Effect.provide(opts.api.layer)),
        }),
      ),
      Layer.provide(opts.cliSettings),
      Layer.provide(tty),
      Layer.provide(opts.out.layer),
      Layer.provide(commandTarget),
      Layer.provide(platform),
    ),
    platform,
    legacyProjectStateLayer.pipe(Layer.provide(platform)),
    Layer.succeed(OutputFlag, outputFlag),
    Layer.succeed(CliArgs, { args: opts.cliArgs ?? [] }),
    opts.commandPath === undefined
      ? Layer.empty
      : commandRuntimeLayer(opts.commandPath).pipe(
          Layer.provide([Platform.layer, Platform.cryptoLayer]),
        ),
    linkedProjectCache,
    telemetry,
    analytics,
    mockCommandCredentialsLayer,
    httpClient ?? noopHttpClient,
  );
}
