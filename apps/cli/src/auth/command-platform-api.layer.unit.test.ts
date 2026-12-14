import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { DateTime, Effect, Exit, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import { vi } from "vitest";

import { useTempWorkdir } from "../../tests/helpers/command-mocks.ts";
import { DebugFlag, DnsResolverFlag } from "../command-internal/global-flags.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { TelemetryRuntime } from "../shared/telemetry/runtime.service.ts";
import { makeTelemetryIdentity } from "../shared/telemetry/identity.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { debugLoggerLayer } from "../command-internal/debug-logger.layer.ts";
import { identityStitchLayer } from "../command-internal/identity-stitch.ts";
import { CommandCredentials } from "./command-credentials.service.ts";
import { commandPlatformApiFactoryLayer } from "./command-platform-api-factory.layer.ts";
import { CommandPlatformApiFactory } from "./command-platform-api-factory.service.ts";
import { commandPlatformApiLayer } from "./command-platform-api.layer.ts";
import { CommandPlatformApi } from "./command-platform-api.service.ts";

const VALID_TOKEN = "sbp_" + "a".repeat(40);
const SESSION_LAST_ACTIVE = 1_777_200_000_000;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const TelemetryConfigJson = Schema.fromJsonString(
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    distinct_id: Schema.optionalKey(Schema.String),
    schema_version: Schema.optionalKey(Schema.Finite),
  }),
);

function mockCliSettings(opts: {
  accessToken?: string;
  apiUrl?: string;
  userAgent?: string;
  profile?: string;
  projectHost?: string;
  dashboardUrl?: string;
  profileSource?: "builtin" | "file";
  apiMaxRetries?: number;
}) {
  return Layer.succeed(CommandSettings, {
    githubToken: Option.none(),
    workdirEnvValue: Option.none(),
    profile: opts.profile ?? "supabase",
    profileEnvValue: Option.none(),
    supabaseHome: "/tmp/.supabase",
    apiUrl: opts.apiUrl ?? "https://api.supabase.com",
    projectHost: opts.projectHost ?? "supabase.co",
    poolerHost: "supabase.com",
    dashboardUrl: opts.dashboardUrl ?? "https://supabase.com/dashboard",
    profileSource: opts.profileSource ?? "builtin",
    accessToken:
      opts.accessToken === undefined ? Option.none() : Option.some(Redacted.make(opts.accessToken)),
    projectId: Option.none(),
    workdir: "/tmp",
    explicitWorkdir: false,
    userAgent: opts.userAgent ?? "SupabaseCLI/0.0.0-dev",
    apiMaxRetries: Option.fromUndefinedOr(opts.apiMaxRetries),
  });
}

function mockCredentials(token: Option.Option<string>) {
  return Layer.succeed(CommandCredentials, {
    getAccessToken: Effect.succeed(Option.map(token, Redacted.make)),
    saveAccessToken: () => Effect.void,
    deleteAccessToken: Effect.void,
    deleteAllProjectCredentials: Effect.void,
    deleteProjectCredential: () => Effect.succeed(false),
  });
}

function mockTelemetryRuntime(
  opts: {
    configDir?: string;
    deviceId?: string;
    distinctId?: string;
    isFirstRun?: boolean;
    isTty?: boolean;
    isCi?: boolean;
    debug?: boolean;
  } = {},
) {
  return Layer.succeed(
    TelemetryRuntime,
    TelemetryRuntime.of({
      configDir: opts.configDir ?? "/tmp/supabase-cli-test-home",
      consent: "granted",
      deviceId: opts.deviceId ?? "device-123",
      sessionId: "session-123",
      identity: makeTelemetryIdentity(opts.distinctId),
      isFirstRun: opts.isFirstRun ?? false,
      isTty: opts.isTty ?? false,
      isCi: opts.isCi ?? false,
      os: "darwin",
      arch: "arm64",
      cliVersion: "0.0.0-test",
    }),
  );
}

function mockAnalytics() {
  const aliases: Array<{ distinctId: string; alias: string }> = [];
  const identifies: Array<{ distinctId: string; properties: Record<string, unknown> }> = [];

  const layer = Layer.succeed(
    Analytics,
    Analytics.of({
      capture: () => Effect.void,
      identify: (distinctId, properties = {}) =>
        Effect.sync(() => {
          identifies.push({ distinctId, properties });
        }),
      alias: (distinctId, alias) =>
        Effect.sync(() => {
          aliases.push({ distinctId, alias });
        }),
      groupIdentify: () => Effect.void,
    }),
  );

  return { layer, aliases, identifies };
}

const writeTelemetryConfig = Effect.fnUntraced(function* (
  dir: string,
  opts: { distinctId?: string; enabled?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(dir, "telemetry.json"),
    yield* encodeJson({
      enabled: opts.enabled ?? true,
      device_id: "device-123",
      session_id: "session-123",
      session_last_active: DateTime.formatIso(DateTime.makeUnsafe(SESSION_LAST_ACTIVE)),
      ...(opts.distinctId === undefined ? {} : { distinct_id: opts.distinctId }),
      schema_version: 1,
    }),
  );
});

const readTelemetryConfig = Effect.fnUntraced(function* (configDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Schema.decodeEffect(TelemetryConfigJson)(
    yield* fs.readFileString(path.join(configDir, "telemetry.json")),
  );
});

function withBaseDeps(
  opts: {
    analytics?: ReturnType<typeof mockAnalytics>;
    configDir?: string;
    distinctId?: string;
    isFirstRun?: boolean;
    isTty?: boolean;
    isCi?: boolean;
    debug?: boolean;
  } = {},
) {
  const analytics = opts.analytics ?? mockAnalytics();
  /* Builds the shared `IdentityStitch` service from the test's Analytics/TelemetryRuntime fakes
     and Bun's FileSystem/Path; alias/persist assertions rely on this real service instance. */
  const identityStitch = identityStitchLayer.pipe(
    Layer.provide(analytics.layer),
    Layer.provide(
      mockTelemetryRuntime({
        configDir: opts.configDir,
        distinctId: opts.distinctId,
        isFirstRun: opts.isFirstRun,
        isTty: opts.isTty,
        isCi: opts.isCi,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
  return <ROut, E, RIn>(layer: Layer.Layer<ROut, E, RIn>) =>
    layer.pipe(
      Layer.provide(identityStitch),
      Layer.provide(debugLoggerLayer),
      Layer.provide(Layer.succeed(DebugFlag, opts.debug ?? false)),
      // The lazy platform-API factory's DoH fetch layer reads the DNS-resolver flag.
      Layer.provide(Layer.succeed(DnsResolverFlag, "native")),
    );
}

function captureRequests(responseHeaders: Record<string, string> = {}, status = 200) {
  const requests: Array<{
    url: string;
    headers: Readonly<Record<string, string | undefined>>;
  }> = [];
  const httpClient = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    requests.push({ url: request.url, headers: request.headers });
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify([]), {
          status,
          headers: { "content-type": "application/json", ...responseHeaders },
        }),
      ),
    );
  });
  return { layer: Layer.succeed(HttpClient.HttpClient, httpClient), requests };
}

describe("commandPlatformApiLayer", () => {
  const telemetryDir = useTempWorkdir("supabase-platform-api-");

  it.effect("uses env access token over keyring-stored token", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.some("sbp_" + "9".repeat(40)))),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();
      expect(http.requests).toHaveLength(1);
      expect(http.requests[0]?.headers.authorization).toBe(`Bearer ${VALID_TOKEN}`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses CommandCredentials.getAccessToken when env is unset", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({})),
      Layer.provide(mockCredentials(Option.some(VALID_TOKEN))),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();
      expect(http.requests[0]?.headers.authorization).toBe(`Bearer ${VALID_TOKEN}`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with AccessTokenRequiredError when no token is configured", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({})),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const api = yield* CommandPlatformApi;
          return yield* api.v1.listAllProjects();
        }).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const errorJson = yield* encodeJson(exit.cause);
        expect(errorJson).toContain("AccessTokenRequiredError");
        expect(errorJson).toContain("Access token not provided");
      }
    });
  });

  it.effect("stamps the active profile and its dashboard on the missing-token error", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(
        mockCliSettings({
          profile: "acme",
          dashboardUrl: "https://dash.acme.dev",
          profileSource: "file",
        }),
      ),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Effect.gen(function* () {
          const api = yield* CommandPlatformApi;
          return yield* api.v1.listAllProjects();
        }).pipe(Effect.provide(layer)),
      );
      expect(error).toMatchObject({
        _tag: "AccessTokenRequiredError",
        profile: "acme",
        dashboardUrl: "https://dash.acme.dev",
        profileSource: "file",
      });
    });
  });

  it.effect("stamps the profile when the token disappears after the auth gate", () => {
    const http = captureRequests();
    let reads = 0;
    const credentials = Layer.succeed(CommandCredentials, {
      getAccessToken: Effect.sync(() =>
        reads++ === 0 ? Option.some(Redacted.make(VALID_TOKEN)) : Option.none(),
      ),
      saveAccessToken: () => Effect.void,
      deleteAccessToken: Effect.void,
      deleteAllProjectCredentials: Effect.void,
      deleteProjectCredential: () => Effect.succeed(false),
    });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(
        mockCliSettings({
          profile: "acme",
          dashboardUrl: "https://dash.acme.dev",
          profileSource: "file",
        }),
      ),
      Layer.provide(credentials),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Effect.gen(function* () {
          const api = yield* CommandPlatformApi;
          return yield* api.v1.listAllProjects();
        }).pipe(Effect.provide(layer)),
      );
      expect(reads).toBe(2);
      expect(error).toMatchObject({
        _tag: "AccessTokenRequiredError",
        profile: "acme",
        dashboardUrl: "https://dash.acme.dev",
        profileSource: "file",
      });
    });
  });

  it.effect("fails with the invalid-token error when the env token is malformed", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: "sbp_not_a_valid_token" })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const api = yield* CommandPlatformApi;
          return yield* api.v1.listAllProjects();
        }).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const errorJson = yield* encodeJson(exit.cause);
        expect(errorJson).toContain("InvalidAccessTokenError");
        expect(errorJson).toContain("Invalid access token format");
      }
      expect(http.requests).toHaveLength(0);
    });
  });

  it.effect("sends the CLI User-Agent and no X-Supabase-Command headers", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(
        mockCliSettings({ accessToken: VALID_TOKEN, userAgent: "SupabaseCLI/1.123.4" }),
      ),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();
      expect(http.requests[0]?.headers["user-agent"]).toBe("SupabaseCLI/1.123.4");
      expect(http.requests[0]?.headers["x-supabase-command"]).toBeUndefined();
      expect(http.requests[0]?.headers["x-supabase-command-run-id"]).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends a failing request once when SUPABASE_API_MAX_RETRIES is 0", () => {
    // `Retry-After: 0` keeps any retry from waiting on the test clock.
    const http = captureRequests({ "Retry-After": "0" }, 500);
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN, apiMaxRetries: 0 })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      const exit = yield* Effect.exit(api.v1.listAllProjects());
      expect(Exit.isFailure(exit)).toBe(true);
      expect(http.requests).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the client's default retries when SUPABASE_API_MAX_RETRIES is unset", () => {
    const http = captureRequests({ "Retry-After": "0" }, 500);
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      const exit = yield* Effect.exit(api.v1.listAllProjects());
      expect(Exit.isFailure(exit)).toBe(true);
      expect(http.requests).toHaveLength(6);
    }).pipe(Effect.provide(layer));
  });

  it.effect("targets the configured apiUrl rather than SUPABASE_API_URL env", () => {
    const http = captureRequests();
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(
        mockCliSettings({ accessToken: VALID_TOKEN, apiUrl: "https://api.supabase.green" }),
      ),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();
      expect(http.requests[0]?.url).toContain("https://api.supabase.green/");
    }).pipe(Effect.provide(layer));
  });

  it.effect("debug logs the CLI profile and fully resolved request URL", () => {
    const http = captureRequests();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(
        mockCliSettings({
          accessToken: VALID_TOKEN,
          apiUrl: "https://api.supabase.green",
          profile: "supabase-staging",
          projectHost: "supabase.red",
        }),
      ),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ debug: true }),
    );
    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();
      const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(output).toContain("Supabase CLI ");
      expect(output).toContain("Using profile: supabase-staging (supabase.red)\n");
      expect(output.match(/Using access token from env var\.\.\.\n/g)).toHaveLength(2);
      expect(output).toMatch(
        /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} HTTP GET: https:\/\/api\.supabase\.green\/v1\/projects\n/,
      );
    }).pipe(Effect.ensuring(Effect.sync(() => stderr.mockRestore())), Effect.provide(layer));
  });

  it.effect("stitches identity from X-Gotrue-Id responses outside CI", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir }),
    );

    return Effect.gen(function* () {
      yield* writeTelemetryConfig(configDir);
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([{ distinctId: "user-123", alias: "device-123" }]);
      expect(analytics.identifies).toEqual([]);
      const telemetry = yield* readTelemetryConfig(configDir);
      expect(telemetry.distinct_id).toBe("user-123");
      expect(telemetry.enabled).toBe(true);
      expect(telemetry.schema_version).toBe(1);
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });

  it.effect("does not stitch identity from X-Gotrue-Id responses in CI", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir, isCi: true }),
    );

    return Effect.gen(function* () {
      yield* writeTelemetryConfig(configDir);
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([]);
      expect(analytics.identifies).toEqual([]);
      expect((yield* readTelemetryConfig(configDir)).distinct_id).toBeUndefined();
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });

  it.effect("does not stitch identity in a first-run non-TTY runtime", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir, isFirstRun: true, isTty: false }),
    );

    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([]);
      expect(analytics.identifies).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.exists(path.join(configDir, "telemetry.json"))).toBe(false);
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });

  it.effect("stitches identity in a first-run TTY runtime", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir, isFirstRun: true, isTty: true }),
    );

    return Effect.gen(function* () {
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([{ distinctId: "user-123", alias: "device-123" }]);
      expect(analytics.identifies).toEqual([]);
      expect((yield* readTelemetryConfig(configDir)).distinct_id).toBe("user-123");
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });

  it.effect("does not stitch identity when a distinct_id is already known", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir, distinctId: "existing-user" }),
    );

    return Effect.gen(function* () {
      yield* writeTelemetryConfig(configDir, { distinctId: "existing-user" });
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([]);
      expect(analytics.identifies).toEqual([]);
      expect((yield* readTelemetryConfig(configDir)).distinct_id).toBe("existing-user");
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });

  it.effect("does not stitch identity when legacy telemetry state is disabled", () => {
    const configDir = telemetryDir.current;
    const analytics = mockAnalytics();
    const http = captureRequests({ "X-Gotrue-Id": "user-123" });
    const layer = commandPlatformApiLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      Layer.provide(http.layer),
      withBaseDeps({ analytics, configDir }),
    );

    return Effect.gen(function* () {
      yield* writeTelemetryConfig(configDir, { enabled: false });
      const api = yield* CommandPlatformApi;
      yield* api.v1.listAllProjects();

      expect(analytics.aliases).toEqual([]);
      expect(analytics.identifies).toEqual([]);
      const telemetry = yield* readTelemetryConfig(configDir);
      expect(telemetry.enabled).toBe(false);
      expect(telemetry.distinct_id).toBeUndefined();
    }).pipe(Effect.provide([layer, NodeServices.layer]));
  });
});

// The lazy factory backs the `--linked` db-config resolver's auth-free `--password` path, which
// must build without resolving a token but still surface the auth error once `make` is actually
// reached.
describe("commandPlatformApiFactoryLayer (lazy token)", () => {
  it.effect("builds without resolving an access token even when none is configured", () => {
    const layer = commandPlatformApiFactoryLayer.pipe(
      Layer.provide(mockCliSettings({})),
      Layer.provide(mockCredentials(Option.none())),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const factory = yield* CommandPlatformApiFactory;
      expect(typeof factory.make).toBe("object");
    }).pipe(Effect.provide(layer));
  });

  it.effect("make fails with AccessTokenRequiredError when no token is configured", () => {
    const layer = commandPlatformApiFactoryLayer.pipe(
      Layer.provide(mockCliSettings({})),
      Layer.provide(mockCredentials(Option.none())),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const factory = yield* CommandPlatformApiFactory;
      const exit = yield* Effect.exit(factory.make);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const errorJson = yield* encodeJson(exit.cause);
        expect(errorJson).toContain("AccessTokenRequiredError");
        expect(errorJson).toContain("Access token not provided");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("make resolves a single cached client when a token is configured", () => {
    const layer = commandPlatformApiFactoryLayer.pipe(
      Layer.provide(mockCliSettings({ accessToken: VALID_TOKEN })),
      Layer.provide(mockCredentials(Option.none())),
      withBaseDeps(),
    );
    return Effect.gen(function* () {
      const factory = yield* CommandPlatformApiFactory;
      const first = yield* factory.make;
      const second = yield* factory.make;
      expect(first).toBe(second);
    }).pipe(Effect.provide(layer));
  });
});
