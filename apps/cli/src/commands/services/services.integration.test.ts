import { legacyProjectStateLayer } from "../../shared/config/legacy-project-state.layer.ts";
import { describe, expect, it } from "@effect/vitest";
import { catalogPins, orioledbVersions } from "@supabase/stack/internal/artifacts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { CliOutput, Command } from "effect/cli";
import {
  Cause,
  Data,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Predicate,
  Redacted,
  Schema,
  Stdio,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { CommandCredentials } from "../../auth/command-credentials.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { INVALID_PROJECT_REF_MESSAGE } from "../../config/project-ref.service.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { GLOBAL_FLAGS, OutputFlag } from "../../command-internal/global-flags.ts";
import { stackBackendLayer } from "../../command-internal/stack-backend.ts";
import {
  mockAnalytics,
  mockOutput,
  mockRuntimeInfo,
  mockTty,
  processEnvLayer,
} from "../../../tests/helpers/mocks.ts";
import { mockTelemetryStateTracked, useTempWorkdir } from "../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import { dockerfileServiceImageRaw } from "../../shared/services/dockerfile-images.ts";
import { postgresImageForDbMajorVersion } from "../../shared/services/services.shared.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import { processControlLayer } from "../../shared/runtime/process-control.layer.ts";
import { TelemetryRuntime } from "../../shared/telemetry/runtime.service.ts";
import { makeTelemetryIdentity } from "../../shared/telemetry/identity.ts";
import { servicesCommand, servicesDelivery } from "./services.command.ts";
import { CommandExecutor, commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { cliConfigValuesTestLayer } from "../../../tests/helpers/config-values-layer.ts";

const services = (flags: Record<string, never>) =>
  CommandExecutor.use((executor) =>
    executor.run(servicesDelivery, flags, commandProjectLayer),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["services"])]));

const LOCAL_POSTGRES_VERSION = dockerfileServiceImageRaw("pg").split(":")[1] ?? "";

/**
 * The real stack catalog's pinned upstream version for `sourceService` — the default pin, or
 * (for postgres) the additional 15.x line when `additional` is set. Derived rather than
 * hardcoded, so a catalog bump never makes these "stack backend" assertions go stale.
 */
function catalogUpstreamVersion(
  sourceService: string,
  options: { readonly additional?: boolean } = {},
): string {
  const wantDefault = !(options.additional ?? false);
  const entry = catalogPins().find(
    (candidate) => candidate.sourceService === sourceService && candidate.isDefault === wantDefault,
  );
  if (entry === undefined) {
    throw new Error(`No catalog pin for '${sourceService}' (default=${wantDefault}).`);
  }
  return entry.pin.upstreamVersion;
}

/** Shape of one row in the `--output json` services array. */
const ServiceRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    local: Schema.String,
    remote: Schema.String,
  }),
);

const decodeServiceRows = Schema.decodeEffect(Schema.fromJsonString(ServiceRows));

// Isolated default workdir: `process.cwd()` would read the developer's real
// `apps/cli/supabase/.temp/` state (e.g. the pinned `postgres-version` written
// by a local `supabase start`), making these tests machine-dependent.
const defaultWorkdir = useTempWorkdir("supabase-services-");

function setup(
  opts: {
    format?: "text" | "json" | "stream-json";
    outputFlag?: Option.Option<"env" | "pretty" | "json" | "toml" | "yaml">;
    workdir?: string;
    accessToken?: string;
    accessTokenFailure?: PlatformError.PlatformError;
    apiUrl?: string;
  } = {},
) {
  const out = mockOutput({
    format: opts.format ?? "text",
    interactive: (opts.format ?? "text") === "text",
  });
  const telemetry = mockTelemetryStateTracked();
  const cachedRefs: string[] = [];

  return {
    out,
    telemetry,
    cachedRefs,
    layer: Layer.mergeAll(
      cliConfigValuesTestLayer,
      NodeServices.layer,
      legacyProjectStateLayer.pipe(Layer.provide(NodeServices.layer)),
      FetchHttpClient.layer,
      mockRuntimeInfo({
        cwd: opts.workdir ?? defaultWorkdir.current,
        homeDir: opts.workdir ?? defaultWorkdir.current,
      }),
      out.layer,
      telemetry.layer,
      mockAnalytics().layer,
      processControlLayer,
      NodeCrypto.layer,
      Layer.succeed(OutputFlag, opts.outputFlag ?? Option.none()),
      Layer.succeed(
        CommandSettings,
        CommandSettings.of({
          githubToken: Option.none(),
          workdirEnvValue: Option.none(),
          profile: "supabase",
          profileEnvValue: Option.none(),
          supabaseHome: "/tmp/.supabase",
          apiUrl: opts.apiUrl ?? "https://api.supabase.com",
          projectHost: "supabase.co",
          poolerHost: "supabase.com",
          dashboardUrl: "https://supabase.com/dashboard",
          profileSource: "builtin",
          accessToken: Option.none(),
          projectId: Option.none(),
          workdir: opts.workdir ?? defaultWorkdir.current,
          explicitWorkdir: false,
          userAgent: "SupabaseCLI/test",
          apiMaxRetries: Option.none(),
        }),
      ),
      Layer.succeed(
        CommandCredentials,
        CommandCredentials.of(commandCredentialsMock(opts.accessToken, opts.accessTokenFailure)),
      ),
      Layer.succeed(
        LinkedProjectCache,
        LinkedProjectCache.of({
          cache: (ref) =>
            Effect.sync(() => {
              cachedRefs.push(ref);
            }),
        }),
      ),
    ),
  };
}

function commandCredentialsMock(
  accessToken?: string,
  accessTokenFailure?: PlatformError.PlatformError,
) {
  return {
    getAccessToken:
      accessTokenFailure !== undefined
        ? Effect.fail(accessTokenFailure)
        : Effect.succeed(
            accessToken === undefined
              ? Option.none()
              : Option.some(Redacted.make(accessToken, { label: "SUPABASE_ACCESS_TOKEN" })),
          ),
    saveAccessToken: () => Effect.die("unexpected saveAccessToken"),
    deleteAccessToken: Effect.die("unexpected deleteAccessToken"),
    deleteAllProjectCredentials: Effect.void,
    deleteProjectCredential: () => Effect.succeed(false),
  };
}

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([servicesCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

const makeWorkdir = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "supabase-services-" });
});

const makeProjectWithConfig = Effect.fnUntraced(function* (config: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-services-config-" });
  const configDir = path.join(workdir, "supabase");
  yield* fs.makeDirectory(configDir, { recursive: true });
  yield* fs.writeFileString(path.join(configDir, "config.toml"), config);
  return workdir;
});

const makeProjectWithConfigFiles = Effect.fnUntraced(function* (opts: {
  toml: string;
  json: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workdir = yield* makeProjectWithConfig(opts.toml);
  yield* fs.writeFileString(path.join(workdir, "supabase", "config.json"), opts.json);
  return workdir;
});

const makeProjectWithDbMajorVersion = (majorVersion: number) =>
  makeProjectWithConfig(`[db]\nmajor_version = ${majorVersion}\n`);

const writeTempFile = Effect.fnUntraced(function* (workdir: string, name: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = path.join(workdir, "supabase", ".temp");
  yield* fs.makeDirectory(tempDir, { recursive: true });
  yield* fs.writeFileString(path.join(tempDir, name), content);
});

// `postgresImageForDbMajorVersion` always returns the raw docker.io reference (slim translation
// is a downstream concern); its tag is the Dockerfile-generated one, which always matches the
// catalog's pinned upstream version, so this is the same version the CLI reports whether or not
// the slim flag is on.
function postgresVersionForDbMajorVersion(majorVersion: number): string {
  const image = postgresImageForDbMajorVersion(majorVersion);
  if (image === undefined) {
    throw new Error(`Missing Postgres image for db major ${majorVersion}.`);
  }
  return image.slice(image.lastIndexOf(":") + 1);
}

class ServicesTestServerError extends Data.TaggedError("ServicesTestServerError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

function expectFailureTag(exit: Exit.Exit<unknown, unknown>, tag: string) {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) {
    return;
  }

  const failure = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(failure)).toBe(true);
  if (Option.isSome(failure)) {
    expect(Predicate.isTagged(failure.value, tag), Cause.pretty(exit.cause)).toBe(true);
  }
}

describe("services", () => {
  it.effect("caches the linked ref once on credential storage permission failure", () => {
    const { layer, cachedRefs } = setup({
      accessTokenFailure: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFileString",
        description: "permission denied",
      }),
    });

    return Effect.gen(function* () {
      const ref = "abcdefghijklmnopqrst";
      yield* writeTempFile(defaultWorkdir.current, "project-ref", ref);
      const exit = yield* services({}).pipe(Effect.provide(layer), Effect.exit);
      expectFailureTag(exit, "PlatformError");
      expect(cachedRefs).toEqual([ref]);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  // `it.live`: the command wiring drives real timeouts, so it needs the live clock.
  it.live("runs tokenless local service listing through command wiring", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const workdir = yield* makeWorkdir();
      const out = mockOutput({ format: "text", interactive: false });
      const analytics = mockAnalytics();
      const args = ["services"];
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        NodeServices.layer,
        NodeCrypto.layer,
        legacyProjectStateLayer.pipe(Layer.provide(NodeServices.layer)),
        processControlLayer,
        CliOutput.layer(textCliOutputFormatter()),
        out.layer,
        analytics.layer,
        commandExecutorLayer,
        processEnvLayer({ SUPABASE_HOME: workdir, SUPABASE_NO_KEYRING: "1" }),
        mockRuntimeInfo({ cwd: workdir, homeDir: workdir }),
        mockTty({ stdinIsTty: false, stdoutIsTty: false }),
        Stdio.layerTest({ args: Effect.succeed(args) }),
        Layer.succeed(
          TelemetryRuntime,
          TelemetryRuntime.of({
            configDir: path.join(workdir, ".supabase"),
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

      yield* Command.runWith(testRoot, { version: "0.0.0-test" })(args).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("supabase/postgres");
      expect(out.stdoutText).toContain("supabase/gotrue");
      expect(out.stderrText).not.toContain("Access token not provided");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("prints the services table by default", () => {
    const { layer, out } = setup();

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("supabase/postgres");
      expect(out.stdoutText).toContain("supabase/gotrue");
      expect(out.stdoutText).toContain("supabase/storage-api");
      expect(out.stderrText).toBe("");
    });
  });

  it.effect("emits a services JSON array for --output json", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toHaveLength(10);
      expect(rows[0]).toMatchObject({
        name: "supabase/postgres",
        local: LOCAL_POSTGRES_VERSION,
      });
    });
  });

  it.effect("reports the configured Postgres version for local projects", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(15);
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "supabase/postgres",
          local: postgresVersionForDbMajorVersion(15),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the stack artifact catalog when the stack backend is selected", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(15);
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(out.stderrText).toBe("");
      expect(rows).toHaveLength(12);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: catalogUpstreamVersion("postgres", { additional: true }),
        }),
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/mailpit",
          local: catalogUpstreamVersion("mailpit"),
        }),
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/storage",
          local: catalogUpstreamVersion("storage"),
        }),
      );
      expect(rows.map((row) => row.name)).not.toContain("ghcr.io/supabase/cli/vector");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("applies the stack PostgreSQL environment override", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(17);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(
        path.join(workdir, "supabase", ".env"),
        "SUPABASE_DB_MAJOR_VERSION=15\n",
      );
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: catalogUpstreamVersion("postgres", { additional: true }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the pinned OrioleDB build selected by SUPABASE_DB_ORIOLEDB_VERSION", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(17);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const [orioledb = ""] = orioledbVersions();
      yield* fs.writeFileString(
        path.join(workdir, "supabase", ".env"),
        `SUPABASE_DB_ORIOLEDB_VERSION=${orioledb}\n`,
      );
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

      expect(yield* decodeServiceRows(out.stdoutText)).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: `${orioledb}-orioledb`,
        }),
      );
      expect(out.stderrText).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to stack catalog defaults for unsupported database config and ignores legacy pins",
    () =>
      Effect.gen(function* () {
        const workdir = yield* makeProjectWithDbMajorVersion(16);
        yield* writeTempFile(workdir, "postgres-version", "legacy-postgres-tag\n");
        yield* writeTempFile(workdir, "gotrue-version", "legacy-auth-tag\n");
        const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

        yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

        const rows = yield* decodeServiceRows(out.stdoutText);
        expect(rows).toContainEqual(
          expect.objectContaining({
            name: "ghcr.io/supabase/cli/postgres",
            local: catalogUpstreamVersion("postgres"),
          }),
        );
        expect(rows).toContainEqual(
          expect.objectContaining({
            name: "ghcr.io/supabase/cli/auth",
            local: catalogUpstreamVersion("auth"),
          }),
        );
        expect(out.stderrText).toContain("unsupported PostgreSQL major version: 16");
        expect(out.stderrText).toContain("using default stack catalog versions");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports malformed config causes before falling back to the stack catalog", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithConfig("[db]\nmajor_version = ");
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: catalogUpstreamVersion("postgres"),
        }),
      );
      expect(out.stderrText).toMatch(/^failed to read config:/);
      expect(out.stderrText).toContain("using default stack catalog versions");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an invalid supabase.lock before falling back to the bundled versions", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(17);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(path.join(workdir, "supabase", "supabase.lock"), "{ not json");
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));

      expect(yield* decodeServiceRows(out.stdoutText)).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: catalogUpstreamVersion("postgres"),
        }),
      );
      expect(out.stderrText).toContain("supabase/supabase.lock");
      expect(out.stderrText).toContain("using default stack catalog versions");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads config.json over config.toml for local image selection", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithConfigFiles({
        toml: "[db]\nmajor_version = 17\n",
        json: '{"db":{"major_version":15}}',
      });
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "supabase/postgres",
          local: postgresVersionForDbMajorVersion(15),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("applies linked-project remote config overrides when choosing the local image", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithConfig(`
[db]
major_version = 17

[remotes.linked]
project_id = "abcdefghijklmnopqrst"

[remotes.linked.db]
major_version = 15
`);
      yield* writeTempFile(workdir, "project-ref", "abcdefghijklmnopqrst");
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "supabase/postgres",
          local: postgresVersionForDbMajorVersion(15),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("warns and skips the remote lookup for a malformed linked project ref", () =>
    Effect.gen(function* () {
      const workdir = yield* makeWorkdir();
      yield* writeTempFile(workdir, "project-ref", "not-a-valid-ref");
      const { layer, out } = setup({ workdir });

      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stderrText).toContain(INVALID_PROJECT_REF_MESSAGE);
      expect(out.stdoutText).toContain("supabase/postgres");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // A token present doesn't bypass the format guard (the warning is
  // unconditional on login too) — same code path as the previous test, so this
  // isn't new branch coverage, just pinning that login state can't skip it.
  it.effect("still warns on a malformed ref even when logged in", () =>
    Effect.gen(function* () {
      const workdir = yield* makeWorkdir();
      yield* writeTempFile(workdir, "project-ref", "not-a-valid-ref");
      const { layer, out } = setup({ workdir, accessToken: "sbp_test-token" });

      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stderrText).toContain(INVALID_PROJECT_REF_MESSAGE);
      expect(out.stdoutText).toContain("supabase/postgres");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fetches and merges remote versions for a valid ref when logged in", () =>
    Effect.gen(function* () {
      const workdir = yield* makeWorkdir();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "config.toml"),
        '[db]\nmajor_version = 17\n\n[remotes.linked]\nproject_id = "abcdefghijklmnopqrst"\n\n[remotes.linked.db]\nmajor_version = 15\n',
      );
      yield* writeTempFile(workdir, "project-ref", "abcdefghijklmnopqrst");

      const requests: Array<{ method: string; url: string }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.try({
          catch: (cause) =>
            new ServicesTestServerError({ message: "test API server failed to start", cause }),
          try: () =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch(request) {
                requests.push({ method: request.method, url: request.url });
                const url = new URL(request.url);
                if (url.pathname === "/v1/projects/abcdefghijklmnopqrst") {
                  return Response.json({
                    id: "abcdefghijklmnopqrst",
                    ref: "abcdefghijklmnopqrst",
                    organization_id: "org-id",
                    organization_slug: "org",
                    name: "Linked Project",
                    region: "us-east-1",
                    created_at: "2026-03-13T12:00:00.000Z",
                    status: "ACTIVE_HEALTHY",
                    database: {
                      host: "db.supabase.internal",
                      version: "17.6.1.200",
                      postgres_engine: "17",
                      release_channel: "ga",
                    },
                  });
                }

                if (url.pathname === "/v1/projects/abcdefghijklmnopqrst/api-keys") {
                  // No service-role key: proves only the fetch+merge wiring, not the
                  // tenant probe (covered in services.shared.unit.test.ts).
                  return Response.json([
                    {
                      name: "anon",
                      id: "publishable-id",
                      type: "publishable",
                      api_key: "publishable-key",
                      description: null,
                    },
                  ]);
                }

                return new Response("not found", { status: 404 });
              },
            }),
        }),
        (running) =>
          // `acquireRelease` types the release as `Effect<unknown, never, _>`, so die instead
          // of fail; the tagged wrapper keeps a failed stop attributable.
          Effect.tryPromise({
            try: () => running.stop(true),
            catch: (cause) =>
              new ServicesTestServerError({ message: "test API server failed to stop", cause }),
          }).pipe(Effect.orDie),
      );

      const { layer, out } = setup({
        workdir,
        accessToken: "sbp_test-token",
        apiUrl: server.url.origin,
        outputFlag: Option.some("json"),
      });

      yield* services({}).pipe(Effect.provide(layer));

      const remoteRequests = requests.splice(0).map(({ method, url }) => ({
        method,
        url,
        path: `${new URL(url).pathname}${new URL(url).search}`,
      }));
      expect(remoteRequests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /v1/projects/abcdefghijklmnopqrst/api-keys?reveal=true",
        "GET /v1/projects/abcdefghijklmnopqrst",
      ]);
      assertPermissionDrift({
        command: "services",
        requests: remoteRequests,
        apiUrl: server.url.origin,
        exact: true,
      });
      expect(out.stderrText).not.toContain(INVALID_PROJECT_REF_MESSAGE);
      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "supabase/postgres",
          local: postgresVersionForDbMajorVersion(15),
          remote: "17.6.1.200",
        }),
      );

      const stack = setup({
        workdir,
        accessToken: "sbp_test-token",
        apiUrl: server.url.origin,
        outputFlag: Option.some("json"),
      });
      yield* services({}).pipe(
        Effect.provide(Layer.mergeAll(stack.layer, stackBackendLayer("stack"))),
      );
      const stackRows = yield* decodeServiceRows(stack.out.stdoutText);
      expect(stackRows).toContainEqual(
        expect.objectContaining({
          name: "ghcr.io/supabase/cli/postgres",
          local: catalogUpstreamVersion("postgres"),
          remote: "17.6.1.200",
        }),
      );
      expect(stack.out.stderrText).toContain(
        "Run supabase link to update services set to linked (the default) in supabase/supabase.lock",
      );
      expect(stack.out.stderrText).not.toContain("You are running different service versions");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports pinned legacy temp service versions", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithDbMajorVersion(15);
      yield* writeTempFile(workdir, "postgres-version", "15.1.0.117\n");
      yield* writeTempFile(workdir, "gotrue-version", "2.74.2\n");
      yield* writeTempFile(workdir, "storage-version", "v1.28.0\n");
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "supabase/postgres", local: "15.1.0.117" }),
          // A bare pin shows the v-prefixed tag start runs.
          expect.objectContaining({ name: "supabase/gotrue", local: "v2.74.2" }),
          expect.objectContaining({ name: "supabase/storage-api", local: "v1.28.0" }),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the Deno 1 edge-runtime image instead of the temp pin", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithConfig("[edge_runtime]\ndeno_version = 1\n");
      yield* writeTempFile(workdir, "edge-runtime-version", "v9.9.9\n");
      const { layer, out } = setup({ outputFlag: Option.some("json"), workdir });

      yield* services({}).pipe(Effect.provide(layer));

      const rows = yield* decodeServiceRows(out.stdoutText);
      expect(rows).toContainEqual(
        expect.objectContaining({
          name: "supabase/edge-runtime",
          local: "v1.68.4",
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["legacy", undefined],
    ["stack", "stack"],
  ] as const)(
    "fails naming the source when a config value is invalid (%s backend)",
    ([, backend]) =>
      Effect.gen(function* () {
        const workdir = yield* makeProjectWithConfig('project_id = "demo"\n');
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(workdir, "supabase", ".env"),
          "SUPABASE_API_PORT=notaport\n",
        );
        const { layer } = setup({ workdir });

        const exit = yield* services({}).pipe(
          Effect.provide(
            backend === undefined ? layer : Layer.mergeAll(layer, stackBackendLayer(backend)),
          ),
          Effect.exit,
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("CliConfigValueError");
          expect(causeText).toContain('Invalid SUPABASE_API_PORT="notaport"');
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("prints config load errors and falls back to the default matrix", () =>
    Effect.gen(function* () {
      const workdir = yield* makeProjectWithConfig("[db]\nmajor_version = ");
      yield* writeTempFile(workdir, "storage-version", "v9.9.9\n");
      const { layer, out } = setup({ workdir });

      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("supabase/postgres");
      expect(out.stdoutText).not.toContain("v9.9.9");
      expect(out.stderrText).not.toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("emits structured JSON for --output pretty combined with --output-format json", () => {
    // --output pretty defers to --output-format json instead of forcing the
    // human-readable table.
    const { layer, out } = setup({ format: "json", outputFlag: Option.some("pretty") });

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      expect(JSON.parse(out.stdoutText)).toMatchObject({
        message: "",
        services: expect.arrayContaining([
          expect.objectContaining({
            name: "supabase/postgres",
            local: LOCAL_POSTGRES_VERSION,
          }),
        ]),
      });
    });
  });

  it.effect("emits structured JSON for --output-format stream-json", () => {
    const { layer, out } = setup({ format: "stream-json" });

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
      expect(out.events.find((event) => event.type === "result")?.data).toMatchObject({
        message: "",
        services: expect.arrayContaining([
          expect.objectContaining({
            name: "supabase/postgres",
            local: LOCAL_POSTGRES_VERSION,
          }),
        ]),
      });
    });
  });

  it.effect("emits a TOML services array for --output toml", () => {
    const { layer, out } = setup({ outputFlag: Option.some("toml") });

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("[[services]]");
      // The hand-written imageVersion struct emits PascalCase field names in
      // declaration order (Name, Local, Remote) with 2-space indent.
      expect(out.stdoutText).toContain('  Name = "supabase/postgres"');
    });
  });

  it.effect("emits a YAML services array for --output yaml", () => {
    const { layer, out } = setup({ outputFlag: Option.some("yaml") });

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("- name: supabase/postgres");
      expect(out.stdoutText).toContain(`local: ${LOCAL_POSTGRES_VERSION}`);
    });
  });

  it.effect("rejects --output env", () => {
    const { layer } = setup({ outputFlag: Option.some("env") });

    return Effect.gen(function* () {
      const exit = yield* services({}).pipe(Effect.provide(layer), Effect.exit);
      expectFailureTag(exit, "ServicesEnvNotSupportedError");
    });
  });

  it.effect("warns to stderr when the project-ref file exists but cannot be read", () =>
    // A directory at the ref path makes `exists()` true but `readFileString()`
    // fail (EISDIR), exercising the read-error branch distinct from "file absent".
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workdir = yield* makeWorkdir();
      yield* fs.makeDirectory(path.join(workdir, "supabase", ".temp", "project-ref"), {
        recursive: true,
      });
      const { layer, out } = setup({ workdir });

      yield* services({}).pipe(Effect.provide(layer));

      expect(out.stderrText).toContain("failed to load project ref: ");
      expect(out.stdoutText).toContain("supabase/postgres");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("flushes telemetry state after the command finishes", () => {
    const { layer, telemetry } = setup();

    return Effect.gen(function* () {
      yield* services({}).pipe(Effect.provide(layer));
      expect(telemetry.flushed).toBe(true);
    });
  });
});
