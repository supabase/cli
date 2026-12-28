import * as Platform from "../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Redacted,
  Stream,
} from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { DatabaseInstance, Stack } from "@supabase/stack/effect";
import { vi } from "vitest";

const fixtureNet = vi.hoisted(() => ({ directHostReachable: false }));

vi.mock("node:net", (importOriginal) =>
  Promise.all([
    import("../../tests/helpers/refuse-invalid-db-hosts.ts"),
    importOriginal<typeof import("node:net")>(),
  ]).then(([helper, net]) => helper.refuseInvalidDbHosts(net, fixtureNet)),
);

import {
  mockAnalytics,
  mockOutput,
  mockRuntimeInfo,
  mockTelemetryRuntime,
  mockTty,
} from "../../tests/helpers/mocks.ts";
import { CommandPlatformApi } from "../auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../auth/command-platform-api-factory.service.ts";
import {
  VALID_TOKEN,
  mockCommandPlatformApiService,
  mockCommandSettings,
  withConfigEnv,
} from "../../tests/helpers/command-mocks.ts";
import { pinnedConfigProvider } from "../../tests/helpers/config-env-pins.ts";
import {
  cliConfigValuesTestLayer,
  flagInput,
  withHermeticShellTier,
} from "../../tests/helpers/config-values-layer.ts";
import { withReachableDirectHost } from "../../tests/helpers/refuse-invalid-db-hosts.ts";
import { unusedGateway } from "../../tests/helpers/unused-stack.ts";
import { assertBlockDrift } from "../../tests/helpers/permission-drift.ts";
import {
  primaryPoolerConfigs,
  stubManagementApi,
} from "../../tests/helpers/permission-real-layers.ts";
import { applicableOperations } from "../../tests/helpers/permission-registry.ts";
import type { ActiveFlags } from "../../tests/helpers/permission-registry.ts";
import {
  dbConfig,
  dbConfigLayer,
  dbConfigPoolerFallback,
  dbConfigResolverLayer,
  resolveLinkedConn,
} from "./db-config.layer.ts";
import { DbConfigIpv6Error, DbConfigLibpqEnvError } from "./db-config.errors.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  OutputFlag,
  ProfileFlag,
  WorkdirFlag,
  YesFlag,
} from "./global-flags.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { CliConfigFlagInputs, makeCliConfigFlagInputs } from "../config/cli-config-flags.ts";
import { commandTargetLayer } from "../shared/output/command-target.layer.ts";
import { cliConfigValuesLayer } from "../config/cli-config-values.layer.ts";
import { CliConfigValues } from "../config/cli-config-values.service.ts";
import { DebugLogger } from "../shared/output/debug-logger.service.ts";
import { identityStitchLayer } from "./identity-stitch.ts";
import { DbConfigResolver } from "./db-config.service.ts";
import type { DbConnectionInput } from "./db-config.types.ts";
import { hostedMutationPreapproval } from "./hosted-consent/hosted-consent.ts";
import type { HostedMutationConsent } from "./hosted-consent/hosted-consent.token.ts";
import type { ResolvedTarget } from "./target/resolve-target.ts";
import {
  SUGGEST_CA_VERIFICATION,
  SUGGEST_ENV_VAR,
  SUGGEST_NETWORK_RESTRICTIONS,
} from "./connect-errors.ts";
import { DbConnectError } from "./db-connection.errors.ts";
import { toConnectError } from "./db-connection.sql-pg.layer.ts";
import { DbConnection, type DbSession, type PgConnInput } from "./db-connection.service.ts";
import { rootCaBundle } from "./supabase-tls.ts";
import { StackApi } from "./stack-api.ts";
import { stackBackendLayer } from "./stack-backend.ts";
import { selection } from "../../tests/helpers/pins.ts";

// `--local` / `--db-url` never touch the Management API stack, so the resolver
// builds with simple ambient stubs. The `--linked` sub-flow (login-role,
// pooler, unban, backoff) requires the real management runtime with a mocked
// HTTP transport and is covered separately by the cli-e2e parity harness.
const mockDebugLogger = Layer.succeed(DebugLogger, {
  debug: () => Effect.void,
  http: () => Effect.void,
});

const mockDbConnection = Layer.succeed(DbConnection, {
  connect: () => Effect.die("unexpected connect() in --local/--db-url resolver test"),
});

const explicitEnv = (
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env ?? {}).flatMap(([name, value]): Array<[string, string]> =>
      value === undefined ? [] : [[name, value]],
    ),
  );

function buildResolver(
  workdir: string,
  opts: {
    readonly projectHost?: string;
    readonly poolerHost?: string;
    readonly dbConnection?: Layer.Layer<DbConnection>;
    readonly debugLogger?: Layer.Layer<DebugLogger>;
    readonly configEnv?: Record<string, string | undefined>;
    readonly stackApi?: Layer.Layer<StackApi>;
    readonly stackSelector?: { readonly stack?: string };
    readonly flagPassword?: string;
    readonly projectId?: string;
    readonly output?: ReturnType<typeof mockOutput>;
  } = {},
) {
  const out = opts.output ?? mockOutput();
  const deps = Layer.mergeAll(
    Layer.succeed(
      CliConfigFlagInputs,
      makeCliConfigFlagInputs(
        opts.flagPassword === undefined
          ? []
          : [flagInput("linkedDb.password", "password", opts.flagPassword)],
      ),
    ),
    mockCommandSettings({
      workdir,
      projectHost: opts.projectHost ?? "supabase.co",
      poolerHost: opts.poolerHost,
      projectId: Option.fromNullishOr(opts.projectId),
      ...opts.stackSelector,
    }),
    opts.dbConnection ?? mockDbConnection,
    opts.debugLogger ?? mockDebugLogger,
    out.layer,
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    mockAnalytics().layer,
    mockTelemetryRuntime(),
    mockTty(),
    mockRuntimeInfo(),
    Layer.succeed(ProfileFlag, "supabase"),
    Layer.succeed(WorkdirFlag, Option.some(workdir)),
    Layer.succeed(OutputFlag, Option.none()),
    Layer.succeed(DebugFlag, false),
    Layer.succeed(DnsResolverFlag, "native"),
    // The resolver snapshots the one `IdentityStitch` for its lazy linked
    // stack; `--local`/`--db-url` never force it, but the layer reads it at build.
    identityStitchLayer.pipe(
      Layer.provide(mockAnalytics().layer),
      Layer.provide(mockTelemetryRuntime()),
      Layer.provide(Platform.layer),
    ),
    Platform.layer,
    Layer.effect(ConfigProvider.ConfigProvider, pinnedConfigProvider(explicitEnv(opts.configEnv))),
  );
  const hermeticValues = Layer.effect(
    CliConfigValues,
    Effect.map(Effect.service(CliConfigValues), (real) =>
      withHermeticShellTier(real, explicitEnv(opts.configEnv)),
    ),
  ).pipe(Layer.provide(cliConfigValuesLayer.pipe(Layer.provide(deps))));
  const depsWithValues = Layer.merge(deps, hermeticValues);
  return opts.stackApi === undefined
    ? dbConfigLayer.pipe(Layer.provide(depsWithValues))
    : dbConfigResolverLayer.pipe(Layer.provide(Layer.merge(depsWithValues, opts.stackApi)));
}

function withWorkdir(toml?: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "db-config-" });
    if (toml !== undefined) {
      yield* fs.makeDirectory(path.join(dir, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(dir, "supabase", "config.toml"), toml);
    }
    return dir;
  });
}

const inputFor = (
  target: ResolvedTarget,
  overrides: Partial<DbConnectionInput> = {},
): DbConnectionInput => ({
  target,
  dnsResolver: "native",
  password: Option.none(),
  networkBanRemoval: Option.none(),
  ...overrides,
});

const localTarget: ResolvedTarget = { kind: "local" };
const dbUrlTarget = (url: string): ResolvedTarget => ({
  kind: "db-url",
  url: Redacted.make(url),
});
const linkedTarget = (
  ref: string,
  overrides: Partial<Extract<ResolvedTarget, { readonly kind: "linked" }>> = {},
): ResolvedTarget => ({
  kind: "linked",
  ref,
  source: "file",
  matchesLinkedRef: true,
  ...overrides,
});
const explicitRefTarget = (ref: string, overrides: { readonly matchesLinkedRef?: boolean } = {}) =>
  linkedTarget(ref, { source: "flag", ...overrides });

const approval = hostedMutationPreapproval.pipe(
  Effect.provide(
    Layer.mergeAll(Layer.succeed(YesFlag, true), Layer.succeed(CliArgs, { args: [] })),
  ),
);

const resolveConnection = (
  workdir: string,
  input: DbConnectionInput,
  opts?: Parameters<typeof buildResolver>[1],
) =>
  Effect.gen(function* () {
    const resolver = yield* DbConfigResolver;
    return yield* resolver.resolveConnection(input);
  }).pipe(
    Effect.provide(buildResolver(workdir, opts)),
    Effect.provideServiceEffect(
      ConfigProvider.ConfigProvider,
      pinnedConfigProvider(explicitEnv(opts?.configEnv)),
    ),
  );

const resolvePoolerFallback = (
  workdir: string,
  input: DbConnectionInput,
  opts?: Parameters<typeof buildResolver>[1],
) =>
  Effect.gen(function* () {
    const resolver = yield* DbConfigResolver;
    return yield* resolver.resolvePoolerFallback(input);
  }).pipe(
    Effect.provide(buildResolver(workdir, opts)),
    Effect.provideServiceEffect(
      ConfigProvider.ConfigProvider,
      pinnedConfigProvider(explicitEnv(opts?.configEnv)),
    ),
  );

const assertDbConfigDrift = (
  requests: ReadonlyArray<{ readonly method: string; readonly path: string }>,
  activeFlags: ActiveFlags,
) =>
  assertBlockDrift(dbConfig, {
    activeFlags,
    requests: requests.map((r) => ({
      method: r.method,
      url: `https://api.supabase.com${r.path}`,
    })),
  });

describe("dbConfigResolver (local + db-url)", () => {
  it.effect.each([
    { name: "local", target: localTarget },
    { name: "db-url", target: dbUrlTarget("postgres://alice:password@example.com:6543/appdb") },
  ])("resolves Data API exposure for $name", ({ target }) =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir('[api]\nschemas = ["app", "public"]');
      const result = yield* resolveConnection(dir, inputFor(target));
      expect(result.exposedSchemas).toEqual(["app", "public"]);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("local mode: uses 127.0.0.1 with config.toml db.port/password and is local", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(
        ["[db]", "port = 55555", 'password = "hunter2"', ""].join("\n"),
      );
      return yield* resolveConnection(dir, inputFor(localTarget));
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn).toEqual({
            host: "127.0.0.1",
            port: 55555,
            user: "postgres",
            password: "hunter2",
            database: "postgres",
            // The resolver attaches the connect-failure suggestion context to every resolved
            // connection.
            suggestionContext: {
              dashboardUrl: "https://supabase.com/dashboard",
              profileName: "supabase",
            },
          });
          expect(r.isLocal).toBe(true);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect("local mode: honors SUPABASE_SERVICES_HOSTNAME for the connection host", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(dir, inputFor(localTarget), {
        configEnv: { SUPABASE_SERVICES_HOSTNAME: "host.docker.internal" },
      });
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn.host).toBe("host.docker.internal");
          expect(r.isLocal).toBe(true);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect(
    "local mode on a linked checkout carries the --linked pointer in its connect hint",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* withWorkdir();
        yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "supabase", ".temp", "project-ref"),
          "abcdefghijklmnopqrst",
        );
        const r = yield* resolveConnection(dir, inputFor(localTarget));
        expect(r.conn.suggestionContext).toMatchObject({ linkedCheckout: true });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect(
    "local mode with SUPABASE_PROJECT_ID set and no project-ref file carries the --linked pointer in its connect hint",
    () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        const r = yield* resolveConnection(dir, inputFor(localTarget), {
          projectId: "abcdefghijklmnopqrst",
        });
        expect(r.conn.suggestionContext).toMatchObject({ linkedCheckout: true });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("local mode on an unlinked checkout adds no --linked pointer", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(dir, inputFor(localTarget));
      expect(r.conn.suggestionContext?.linkedCheckout).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("local mode: falls back to default port/password without a config.toml", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(dir, inputFor(localTarget));
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn.port).toBe(54322);
          expect(r.conn.password).toBe("postgres");
          expect(r.isLocal).toBe(true);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect("db-url mode: parses the connection string and percent-decodes the password", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgres://alice:p%40ss@example.com:6543/appdb")),
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn).toEqual({
            host: "example.com",
            port: 6543,
            user: "alice",
            password: "p@ss",
            database: "appdb",
            suggestionContext: {
              dashboardUrl: "https://supabase.com/dashboard",
              profileName: "supabase",
            },
          });
          expect(r.isLocal).toBe(false);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect("db-url mode: a 127.0.0.1 url on the configured db.port is detected as local", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgres://postgres:postgres@127.0.0.1:54322/postgres")),
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.isLocal).toBe(true);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect.each([
    "postgres://postgres:postgres@localhost:54322/postgres",
    "postgres://postgres:postgres@[::1]:54322/postgres",
  ])("db-url mode: the loopback alias %s is local when the services host is 127.0.0.1", (url) =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(dir, inputFor(dbUrlTarget(url)));
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.isLocal).toBe(true);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect(
    "db-url mode: a loopback address the local stack does not use stays remote on the local port",
    () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(dbUrlTarget("postgres://postgres:postgres@127.0.0.2:54322/postgres")),
        );
      }).pipe(
        Effect.tap((r) =>
          Effect.sync(() => {
            expect(r.isLocal).toBe(false);
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      ),
  );

  it.effect(
    "db-url mode: a loopback alias on a port the local database does not use stays remote",
    () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(dbUrlTarget("postgres://postgres:postgres@localhost:5432/postgres")),
        );
      }).pipe(
        Effect.tap((r) =>
          Effect.sync(() => {
            expect(r.isLocal).toBe(false);
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      ),
  );

  it.effect("db-url mode: a multi-host url stays remote even when its primary is local", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(
        dir,
        inputFor(
          dbUrlTarget("postgres://postgres:pw@127.0.0.1:54322,db.example.com:5432/postgres"),
        ),
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn.fallbacks).toEqual([{ host: "db.example.com", port: 5432 }]);
          expect(r.isLocal).toBe(false);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect("db-url mode: a passwordless local url fills the password from config", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(
        ["[db]", "port = 54322", 'password = "hunter2"', ""].join("\n"),
      );
      return yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgres://postgres@127.0.0.1:54322/postgres")),
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.isLocal).toBe(true);
          expect(r.conn.password).toBe("hunter2");
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect(
    "db-url mode: an invalid url fails with a parse error that redacts the password",
    () => {
      return Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(dbUrlTarget("postgres://user:s3cret@ bad host/db")),
        );
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Effect.sync(() => {
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const causeText = Cause.pretty(exit.cause);
              expect(causeText).toContain("DbConfigParseUrlError");
              expect(causeText).toContain("[REDACTED]");
              expect(causeText).not.toContain("s3cret");
            }
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect("db-url mode: preserves sslmode and the libpq options runtime param", () => {
    const url =
      "postgres://postgres:pw@example.com:5432/postgres?sslmode=verify-full&options=reference%3Dabcdefghijklmnop";
    return Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(dir, inputFor(dbUrlTarget(url)));
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn.sslmode).toBe("verify-full");
          expect(r.conn.options).toBe("reference=abcdefghijklmnop");
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    );
  });

  it.effect.each([
    {
      name: "direct database host",
      url: "postgres://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres",
    },
    {
      name: "pooler host",
      url: "postgres://postgres.ref:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    },
  ])("db-url mode: pins the Supabase CA for a $name", ({ url }) =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(dir, inputFor(dbUrlTarget(url)));
      expect(r.isLocal).toBe(false);
      expect(r.conn.sslmode).toBe("require");
      expect(r.conn.sslrootcertInline).toBe(rootCaBundle());
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect.each([
    {
      name: "an explicit sslmode on a Supabase host",
      url: "postgres://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=disable",
      sslmode: "disable",
    },
    {
      name: "a non-Supabase host",
      url: "postgres://postgres:pw@db.example.net:5432/postgres",
      sslmode: undefined,
    },
    {
      name: "a local target on a Supabase host name",
      url: "postgres://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:54322/postgres",
      sslmode: undefined,
      configEnv: { SUPABASE_SERVICES_HOSTNAME: "db.abcdefghijklmnopqrst.supabase.co" },
    },
  ])("db-url mode: leaves TLS untouched for $name", ({ url, sslmode, configEnv }) =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(dir, inputFor(dbUrlTarget(url)), { configEnv });
      expect(r.conn.sslmode).toBe(sslmode);
      expect(r.conn.sslrootcertInline).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("db-url mode: accepts a libpq keyword/value DSN", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      return yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("host=pg.example.com port=6543 user=admin dbname=app")),
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn.host).toBe("pg.example.com");
          expect(r.conn.port).toBe(6543);
          expect(r.conn.user).toBe("admin");
          expect(r.conn.database).toBe("app");
          expect(r.isLocal).toBe(false);
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    ),
  );

  it.effect(
    "db-url mode: a malformed percent escape is a redacted parse error, not a defect",
    () => {
      // `p%zz` is an invalid escape: `new URL` accepts it but `decodeURIComponent`
      // throws. It must surface as a normal parse failure, not an untyped defect.
      return Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(dbUrlTarget("postgres://user:p%zz@example.com/db")),
        );
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Effect.sync(() => {
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              expect(Option.isSome(Cause.findErrorOption(exit.cause))).toBe(true);
              const causeText = Cause.pretty(exit.cause);
              expect(causeText).toContain("DbConfigParseUrlError");
              expect(causeText).toContain("[REDACTED]");
              expect(causeText).not.toContain("p%zz");
            }
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );
});

describe("dbConfigResolver (db-url under the stack backend)", () => {
  const STACK_SQL_PORT = 54329;
  const stackUrl = (port: number) =>
    `postgresql://supabase_admin:postgres@127.0.0.1:${port}/postgres?connect_timeout=10`;

  type StackState = "running" | "stopped" | "partial" | "unregistered";

  const projectStackApi = (root: string, state: StackState, stackName = "default") => {
    const unused = Effect.die("unused by the resolver");
    const database: DatabaseInstance = {
      id: "database-primary",
      service: "database",
      start: unused,
      ready: unused,
      stop: unused,
      restart: () => unused,
      destroy: unused,
      prepare: unused,
      status: Effect.succeed({
        id: "database-primary",
        endpoints:
          state === "running"
            ? [{ name: "sql", protocol: "tcp", host: "127.0.0.1", port: STACK_SQL_PORT }]
            : [],
        config: {
          service: "database",
          pin: selection.database,
          config: {
            databasePassword: Redacted.make("stack-password"),
            jwtSecret: Redacted.make("secret"),
            jwtExpiry: 3600,
          },
          endpoints: {},
        },
        lifecycle: state === "running" ? "running" : "stopped",
        health: state === "running" ? "healthy" : undefined,
        error: undefined,
        exit: undefined,
        currentOperation: undefined,
        // `partial`: the database is stopped but set to wake, so the stack is not fully stopped.
        wakeEnabled: state === "running" || state === "partial",
      }),
      followStatus: Stream.empty,
      readLogs: () => Stream.empty,
      credentials: () => unused,
      saveSnapshot: () => unused,
      restoreSnapshot: () => unused,
      resetData: unused,
    };
    const stack: Stack = {
      id: "b".repeat(64),
      services: { create: () => unused, get: () => Effect.succeed(database), list: unused },
      listenAddress: { get: Effect.succeed("127.0.0.1" as const) },
      apiTls: { get: Effect.undefined },
      credentials: { get: unused },
      composition: {
        plan: () => unused,
        describe: Effect.succeed({
          members: [{ id: database.id, activation: "eager" }],
          dependencies: [],
        }),
        supabase: () => unused,
        configure: () => unused,
        start: unused,
        stop: unused,
        restart: unused,
      },
      startupEndpointChanges: unused,
      stop: unused,
      destroy: unused,
      gateway: unusedGateway,
      commands: { run: () => unused },
    };
    return Layer.succeed(StackApi, {
      create: () => unused,
      open: () => Effect.succeed(stack),
      discover: () => Effect.succeed([]),
      find: (options) =>
        Effect.succeed(
          state !== "unregistered" &&
            ("id" in options ? options.id === stack.id : (options.name ?? "default") === stackName)
            ? Option.some({
                definition: {
                  id: stack.id,
                  identity: { projectRoot: root, branchContext: "main", stackName },
                  runtime: "native" as const,
                  instances: [],
                  lifetime: "detached" as const,
                  composition: { members: [], dependencies: [] },
                },
                host: undefined,
              })
            : Option.none(),
        ),
      findDeleted: () => Effect.die("unused"),
    });
  };

  const resolveOnStack = (
    dir: string,
    url: string,
    stackApi: Layer.Layer<StackApi> = projectStackApi(dir, "running"),
  ) =>
    resolveConnection(dir, inputFor(dbUrlTarget(url)), { stackApi }).pipe(
      Effect.provide(stackBackendLayer("stack")),
    );

  it.effect("resolves Data API exposure for the stack-backed local database", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir('[api]\nschemas = ["app", "public"]');
      const resolved = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running"),
      }).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.exposedSchemas).toEqual(["app", "public"]);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("treats the url printed by `stack status --env` as the local database", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveOnStack(yield* withWorkdir(), stackUrl(STACK_SQL_PORT));
      expect(resolved.isLocal).toBe(true);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("fills a passwordless stack url from the stack's credentials, not [db].password", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(["[db]", 'password = "config-password"', ""].join("\n"));
      const resolved = yield* resolveOnStack(
        dir,
        `postgresql://postgres@127.0.0.1:${STACK_SQL_PORT}/postgres`,
      );
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.password).toBe("stack-password");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps a loopback url on another port remote so it still negotiates TLS", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveOnStack(yield* withWorkdir(), stackUrl(STACK_SQL_PORT + 1));
      expect(resolved.isLocal).toBe(false);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("fills from the stack's credentials when the stack port is also [db].port", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(
        ["[db]", `port = ${STACK_SQL_PORT}`, 'password = "config-password"', ""].join("\n"),
      );
      const resolved = yield* resolveOnStack(
        dir,
        `postgresql://postgres@127.0.0.1:${STACK_SQL_PORT}/postgres`,
      );
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.password).toBe("stack-password");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  for (const state of ["unregistered", "stopped"] as const) {
    it.effect(`resolves the stack url as remote when the project stack is ${state}`, () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        const resolved = yield* resolveOnStack(
          dir,
          stackUrl(STACK_SQL_PORT),
          projectStackApi(dir, state),
        );
        expect(resolved.isLocal).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );
  }

  it.effect("keeps a multi-host url remote even when its primary is the stack endpoint", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveOnStack(
        yield* withWorkdir(),
        `postgresql://postgres:pw@127.0.0.1:${STACK_SQL_PORT},db.example.com:5432/postgres`,
      );
      expect(resolved.conn.fallbacks).toEqual([{ host: "db.example.com", port: 5432 }]);
      expect(resolved.isLocal).toBe(false);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("connects to the stack --stack names instead of the default stack", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const resolved = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running", "feature"),
        stackSelector: { stack: "feature" },
      }).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.port).toBe(STACK_SQL_PORT);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("connects to the stack SUPABASE_STACK names when no selector flag is passed", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const resolved = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running", "feature"),
        configEnv: { SUPABASE_STACK: "feature" },
      }).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.conn.port).toBe(STACK_SQL_PORT);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps a [db].port url remote when --stack selects another stack", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const resolved = yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgresql://postgres:pw@127.0.0.1:54322/postgres")),
        {
          stackApi: projectStackApi(dir, "running", "feature"),
          stackSelector: { stack: "feature" },
        },
      ).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.isLocal).toBe(false);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("ignores SUPABASE_STACK for an explicit [db].port url", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const resolved = yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgresql://postgres@127.0.0.1:54322/postgres")),
        {
          stackApi: projectStackApi(dir, "running", "feature"),
          configEnv: { SUPABASE_STACK: "feature" },
        },
      ).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.password).toBe("postgres");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("ignores SUPABASE_STACK for a url on the default stack's runtime port", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const resolved = yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget(`postgresql://postgres@127.0.0.1:${STACK_SQL_PORT}/postgres`)),
        { stackApi: projectStackApi(dir, "running"), configEnv: { SUPABASE_STACK: "feature" } },
      ).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.password).toBe("stack-password");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps a localhost url local when the selected stack listens on [db].port", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(["[db]", `port = ${STACK_SQL_PORT}`, ""].join("\n"));
      const resolved = yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget(`postgresql://postgres:pw@localhost:${STACK_SQL_PORT}/postgres`)),
        {
          stackApi: projectStackApi(dir, "running", "feature"),
          stackSelector: { stack: "feature" },
        },
      ).pipe(Effect.provide(stackBackendLayer("stack")));
      expect(resolved.isLocal).toBe(true);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("points an unmatched ID-shaped --stack at stack list instead of creating it", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running"),
        stackSelector: { stack: "abcd1234" },
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        message: 'No managed stack is named "abcd1234" in this project or has that ID.',
        suggestion: "Run `supabase stack list` to see managed stacks and their IDs.",
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("joins a missing stack name that starts with - to --stack in the advice", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running"),
        configEnv: { SUPABASE_STACK: "-feature" },
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({ suggestion: "Run supabase start --stack=-feature." });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("never falls back to the default stack when --stack names a missing one", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "running"),
        stackSelector: { stack: "feature" },
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        message: 'The local stack "feature" does not exist for this project.',
        suggestion: "Run supabase start --stack feature.",
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("names a stopped selected stack in the not-running error", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "stopped", "feature"),
        stackSelector: { stack: "feature" },
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        message: 'The local stack "feature" is not running.',
        suggestion: "Run supabase start --stack feature.",
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  for (const state of ["unregistered", "stopped"] as const) {
    it.effect(`points a default stack that is ${state} at supabase start in the project root`, () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        const error = yield* resolveConnection(dir, inputFor(localTarget), {
          stackApi: projectStackApi(dir, state),
        }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
        expect(error).toMatchObject({
          _tag: "LocalDbRunningError",
          message: "The local stack is not running.",
          suggestion: `Run \`supabase start\` in ${dir}.`,
        });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );

    it.effect(
      `also offers --remote for a default stack that is ${state} in a linked checkout`,
      () =>
        Effect.gen(function* () {
          const dir = yield* withWorkdir();
          const error = yield* resolveConnection(dir, inputFor(localTarget), {
            stackApi: projectStackApi(dir, state),
            projectId: "abcdefghijklmnopqrst",
          }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
          expect(error).toMatchObject({
            _tag: "LocalDbRunningError",
            message: "The local stack is not running.",
            suggestion: `Run \`supabase start\` in ${dir}.\nTo use the linked project instead, pass --remote.`,
          });
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );
  }

  it.effect("tells a linked checkout to drop --stack before passing --remote", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "stopped", "feature"),
        stackSelector: { stack: "feature" },
        projectId: "abcdefghijklmnopqrst",
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        suggestion:
          "Run supabase start --stack feature.\nTo use the linked project instead, drop --stack and pass --remote.",
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps the plain --remote hint for a stack SUPABASE_STACK selects", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "stopped", "feature"),
        configEnv: { SUPABASE_STACK: "feature" },
        projectId: "abcdefghijklmnopqrst",
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        suggestion:
          "Run supabase start --stack feature.\nTo use the linked project instead, pass --remote.",
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("points a partly running default stack at stop, then start", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(dir, inputFor(localTarget), {
        stackApi: projectStackApi(dir, "partial"),
      }).pipe(Effect.provide(stackBackendLayer("stack")), Effect.flip);
      expect(error).toMatchObject({
        _tag: "LocalDbRunningError",
        message: "The local stack is only partly running.",
        suggestion: `Run \`supabase stop\`, then \`supabase start\` in ${dir}.`,
      });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("ignores SUPABASE_STACK on the legacy backend", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir(["[db]", "port = 55555", ""].join("\n"));
      const resolved = yield* resolveConnection(dir, inputFor(localTarget), {
        configEnv: { SUPABASE_STACK: "feature" },
      });
      expect(resolved.isLocal).toBe(true);
      expect(resolved.conn.port).toBe(55555);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("does not consult the stack for a non-loopback host", () =>
    Effect.gen(function* () {
      const untouchedStackApi = Layer.succeed(StackApi, {
        create: () => Effect.die("unexpected stack create"),
        open: () => Effect.die("unexpected stack open"),
        discover: () => Effect.die("unexpected stack discover"),
        find: () => Effect.die("unexpected stack lookup"),
        findDeleted: () => Effect.die("unexpected stack lookup"),
      });
      const resolved = yield* resolveOnStack(
        yield* withWorkdir(),
        `postgresql://postgres:pw@db.example.com:${STACK_SQL_PORT}/postgres`,
        untouchedStackApi,
      );
      expect(resolved.isLocal).toBe(false);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );
});

describe("dbConfigResolver (linked config ordering)", () => {
  it.effect("validates the ref-merged config before any network work", () => {
    // The ref is sourced from the config's top-level project_id; the matching remote block
    // sets an unsupported major_version. If validation happened after the connection work,
    // `mockDbConnection.connect()` would die first.
    const ref = "abcdefghijklmnopqrst";
    return Effect.gen(function* () {
      const dir = yield* withWorkdir(
        [
          `project_id = "${ref}"`,
          "[db]",
          "major_version = 15",
          `[remotes.${ref.slice(0, 4)}]`,
          `project_id = "${ref}"`,
          `[remotes.${ref.slice(0, 4)}.db]`,
          "major_version = 99",
          "",
        ].join("\n"),
      );
      return yield* resolveConnection(dir, inputFor(linkedTarget(ref)));
    }).pipe(
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain(
              "Failed reading config: Invalid db.major_version: 99.",
            );
          }
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    );
  });

  it.effect("ad-hoc project refs ignore the linked workdir password and saved pooler URL", () => {
    const linkedRef = "abcdefghijklmnopqrst";
    const adHocRef = "qrstabcdefghijklmnop";

    const previousFetch = globalThis.fetch;
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    const connections: Array<{
      readonly conn: PgConnInput;
      readonly dnsResolver: "native" | "https";
      readonly isLocal: boolean;
    }> = [];
    const session: DbSession = {
      exec: () => Effect.void,
      execBatch: () => Effect.void,
      query: () => Effect.succeed([]),
      extensionExists: () => Effect.succeed(false),
      copyToCsv: () => Effect.succeed(new Uint8Array()),
      queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
    };
    const dbConnection = Layer.succeed(DbConnection, {
      connect: (conn, options) =>
        Effect.sync(() => {
          connections.push({ conn, ...options });
          return session;
        }),
    });
    const fetchMock = Object.assign(
      (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        requests.push({ method, path: url.pathname });

        if (
          method === "GET" &&
          url.pathname === `/v1/projects/${adHocRef}/config/database/pooler`
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify([
                {
                  identifier: "primary",
                  database_type: "PRIMARY",
                  is_using_scram_auth: true,
                  db_user: "postgres",
                  db_host: "db.example",
                  db_port: 5432,
                  db_name: "postgres",
                  connection_string: `postgres://postgres.${adHocRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  connectionString: `postgres://postgres.${adHocRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  default_pool_size: null,
                  max_client_conn: null,
                  pool_mode: "transaction",
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (method === "POST" && url.pathname === `/v1/projects/${adHocRef}/cli/login-role`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                role: "cli_login_role",
                password: "temporary-role-password",
                ttl_seconds: 3600,
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            ),
          );
        }

        return Promise.resolve(
          new Response(JSON.stringify({ message: "unexpected request" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      },
      { preconnect: previousFetch.preconnect },
    );

    globalThis.fetch = fetchMock;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* withWorkdir(
        [`project_id = "${linkedRef}"`, "[db]", "major_version = 15", ""].join("\n"),
      );
      yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
      yield* fs.writeFileString(path.join(dir, "supabase", ".temp", "project-ref"), linkedRef);
      return yield* resolveConnection(
        dir,
        inputFor(
          linkedTarget(adHocRef, {
            source: "flag",
            matchesLinkedRef: false,
            poolerUrl: `postgres://postgres.${linkedRef}:saved-workdir-password@stale.pooler.supabase.com:6543/postgres`,
          }),
        ),
        {
          projectHost: "invalid",
          dbConnection,
          configEnv: {
            SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
            SUPABASE_DB_PASSWORD: "ambient-linked-password",
          },
        },
      );
    }).pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          expect(r.conn).toEqual({
            host: "aws-0-us-east-1.pooler.supabase.com",
            port: 5432,
            user: `cli_login_role.${adHocRef}`,
            password: "temporary-role-password",
            database: "postgres",
            sslmode: "require",
            sslrootcertInline: rootCaBundle(),
            suggestionContext: {
              dashboardUrl: "https://supabase.com/dashboard",
              profileName: "supabase",
            },
          });
          expect(r.ref).toEqual(Option.some(adHocRef));
          expect(requests).toEqual([
            {
              method: "GET",
              path: `/v1/projects/${adHocRef}/config/database/pooler`,
            },
            {
              method: "POST",
              path: `/v1/projects/${adHocRef}/network-bans/retrieve`,
            },
            {
              method: "POST",
              path: `/v1/projects/${adHocRef}/cli/login-role`,
            },
          ]);
          expect(connections).toEqual([
            {
              conn: {
                host: "aws-0-us-east-1.pooler.supabase.com",
                port: 5432,
                user: `cli_login_role.${adHocRef}`,
                password: "temporary-role-password",
                database: "postgres",
                sslmode: "require",
                sslrootcertInline: rootCaBundle(),
              },
              isLocal: false,
              dnsResolver: "native",
            },
          ]);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          globalThis.fetch = previousFetch;
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    );
  });

  it.effect(
    "ad-hoc pooler fallback ignores the linked workdir password and saved pooler URL",
    () => {
      const linkedRef = "abcdefghijklmnopqrst";
      const adHocRef = "qrstabcdefghijklmnop";

      const previousFetch = globalThis.fetch;
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connections: Array<{
        readonly conn: PgConnInput;
        readonly dnsResolver: "native" | "https";
        readonly isLocal: boolean;
      }> = [];
      const session: DbSession = {
        exec: () => Effect.void,
        execBatch: () => Effect.void,
        query: () => Effect.succeed([]),
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
      };
      const dbConnection = Layer.succeed(DbConnection, {
        connect: (conn, options) =>
          Effect.sync(() => {
            connections.push({ conn, ...options });
            return session;
          }),
      });
      const fetchMock = Object.assign(
        (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          const method = init?.method ?? (input instanceof Request ? input.method : "GET");
          requests.push({ method, path: url.pathname });

          if (
            method === "GET" &&
            url.pathname === `/v1/projects/${adHocRef}/config/database/pooler`
          ) {
            return Promise.resolve(
              new Response(
                JSON.stringify([
                  {
                    identifier: "primary",
                    database_type: "PRIMARY",
                    is_using_scram_auth: true,
                    db_user: "postgres",
                    db_host: "db.example",
                    db_port: 5432,
                    db_name: "postgres",
                    connection_string: `postgres://postgres.${adHocRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    connectionString: `postgres://postgres.${adHocRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    default_pool_size: null,
                    max_client_conn: null,
                    pool_mode: "transaction",
                  },
                ]),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }

          if (method === "POST" && url.pathname === `/v1/projects/${adHocRef}/cli/login-role`) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  role: "cli_login_role",
                  password: "temporary-role-password",
                  ttl_seconds: 3600,
                }),
                { status: 201, headers: { "content-type": "application/json" } },
              ),
            );
          }

          return Promise.resolve(
            new Response(JSON.stringify({ message: "unexpected request" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        },
        { preconnect: previousFetch.preconnect },
      );

      globalThis.fetch = fetchMock;

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* withWorkdir(
          [`project_id = "${linkedRef}"`, "[db]", "major_version = 15", ""].join("\n"),
        );
        yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "supabase", ".temp", "project-ref"), linkedRef);
        return yield* resolvePoolerFallback(
          dir,
          inputFor(
            linkedTarget(adHocRef, {
              source: "flag",
              matchesLinkedRef: false,
              poolerUrl: `postgres://postgres.${linkedRef}:saved-workdir-password@stale.pooler.supabase.com:6543/postgres`,
            }),
          ),
          {
            dbConnection,
            configEnv: {
              SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
              SUPABASE_DB_PASSWORD: "ambient-linked-password",
            },
          },
        );
      }).pipe(
        Effect.tap((connOpt) =>
          Effect.sync(() => {
            expect(Option.isSome(connOpt)).toBe(true);
            if (Option.isSome(connOpt)) {
              expect(connOpt.value).toEqual({
                host: "aws-0-us-east-1.pooler.supabase.com",
                port: 5432,
                user: `cli_login_role.${adHocRef}`,
                password: "temporary-role-password",
                database: "postgres",
                sslmode: "require",
                sslrootcertInline: rootCaBundle(),
                suggestionContext: {
                  dashboardUrl: "https://supabase.com/dashboard",
                  profileName: "supabase",
                },
              });
            }
            expect(requests).toEqual([
              {
                method: "GET",
                path: `/v1/projects/${adHocRef}/config/database/pooler`,
              },
              {
                method: "POST",
                path: `/v1/projects/${adHocRef}/network-bans/retrieve`,
              },
              {
                method: "POST",
                path: `/v1/projects/${adHocRef}/cli/login-role`,
              },
            ]);
            expect(connections).toEqual([
              {
                conn: {
                  host: "aws-0-us-east-1.pooler.supabase.com",
                  port: 5432,
                  user: `cli_login_role.${adHocRef}`,
                  password: "temporary-role-password",
                  database: "postgres",
                  sslmode: "require",
                  sslrootcertInline: rootCaBundle(),
                },
                isLocal: false,
                dnsResolver: "native",
              },
            ]);
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect("linked pooler fallback fetches API config when the saved pooler URL is stale", () => {
    const linkedRef = "abcdefghijklmnopqrst";

    const previousFetch = globalThis.fetch;
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    const connections: Array<{
      readonly conn: PgConnInput;
      readonly dnsResolver: "native" | "https";
      readonly isLocal: boolean;
    }> = [];
    const session: DbSession = {
      exec: () => Effect.void,
      execBatch: () => Effect.void,
      query: () => Effect.succeed([]),
      extensionExists: () => Effect.succeed(false),
      copyToCsv: () => Effect.succeed(new Uint8Array()),
      queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
    };
    const dbConnection = Layer.succeed(DbConnection, {
      connect: (conn, options) =>
        Effect.sync(() => {
          connections.push({ conn, ...options });
          return session;
        }),
    });
    const fetchMock = Object.assign(
      (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        requests.push({ method, path: url.pathname });

        if (
          method === "GET" &&
          url.pathname === `/v1/projects/${linkedRef}/config/database/pooler`
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify([
                {
                  identifier: "primary",
                  database_type: "PRIMARY",
                  is_using_scram_auth: true,
                  db_user: "postgres",
                  db_host: "db.example",
                  db_port: 5432,
                  db_name: "postgres",
                  connection_string: `postgres://postgres.${linkedRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  connectionString: `postgres://postgres.${linkedRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  default_pool_size: null,
                  max_client_conn: null,
                  pool_mode: "transaction",
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        return Promise.resolve(
          new Response(JSON.stringify({ message: "unexpected request" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      },
      { preconnect: previousFetch.preconnect },
    );

    globalThis.fetch = fetchMock;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* withWorkdir(
        [`project_id = "${linkedRef}"`, "[db]", "major_version = 15", ""].join("\n"),
      );
      yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
      yield* fs.writeFileString(path.join(dir, "supabase", ".temp", "project-ref"), linkedRef);
      const target = linkedTarget(linkedRef, {
        source: "flag",
        poolerUrl:
          "postgres://postgres.qrstabcdefghijklmnop:saved-workdir-password@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      });
      return yield* resolvePoolerFallback(dir, inputFor(target), {
        projectHost: "supabase.co",
        dbConnection,
        configEnv: {
          SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
          SUPABASE_DB_PASSWORD: "linked-password",
        },
      });
    }).pipe(
      Effect.tap((connOpt) =>
        Effect.sync(() => {
          expect(Option.isSome(connOpt)).toBe(true);
          if (Option.isSome(connOpt)) {
            expect(connOpt.value).toEqual({
              host: "aws-0-us-east-1.pooler.supabase.com",
              port: 5432,
              user: `postgres.${linkedRef}`,
              password: "linked-password",
              database: "postgres",
              sslmode: "require",
              sslrootcertInline: rootCaBundle(),
              suggestionContext: {
                dashboardUrl: "https://supabase.com/dashboard",
                profileName: "supabase",
              },
            });
          }
          expect(requests).toEqual([
            {
              method: "GET",
              path: `/v1/projects/${linkedRef}/config/database/pooler`,
            },
          ]);
          expect(connections).toEqual([]);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          globalThis.fetch = previousFetch;
        }),
      ),
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
    );
  });
});

// An explicit `--project-ref` must unlock the Management API pooler fetch on an IPv4-only
// network, even when it names the linked project, rather than staying confined to the workdir's
// saved `.temp/pooler-url` the way the plain `--linked` path is.
describe("dbConfigResolver (an explicit --project-ref fetches the pooler config)", () => {
  it.effect(
    "an unlinked workdir + explicit --project-ref resolves via the API pooler config, honoring the ambient password with no login-role mint",
    () => {
      const ref = "targetprojectrefabcd";

      const previousFetch = globalThis.fetch;
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const dbConnection = Layer.succeed(DbConnection, {
        connect: () =>
          Effect.die("unexpected connect() — the explicit password path never verify-connects"),
      });
      const fetchMock = Object.assign(
        (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          const method = init?.method ?? (input instanceof Request ? input.method : "GET");
          requests.push({ method, path: url.pathname });

          if (method === "GET" && url.pathname === `/v1/projects/${ref}/config/database/pooler`) {
            return Promise.resolve(
              new Response(
                JSON.stringify([
                  {
                    identifier: "primary",
                    database_type: "PRIMARY",
                    is_using_scram_auth: true,
                    db_user: "postgres",
                    db_host: "db.example",
                    db_port: 5432,
                    db_name: "postgres",
                    connection_string: `postgres://postgres.${ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    connectionString: `postgres://postgres.${ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    default_pool_size: null,
                    max_client_conn: null,
                    pool_mode: "transaction",
                  },
                ]),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }

          return Promise.resolve(
            new Response(JSON.stringify({ message: "unexpected request" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        },
        { preconnect: previousFetch.preconnect },
      );

      globalThis.fetch = fetchMock;

      // Fully unlinked: `withWorkdir()` creates no `supabase/` directory at all,
      // so there is no `.temp/project-ref` and no `.temp/pooler-url` to reuse.
      return Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(explicitRefTarget(ref, { matchesLinkedRef: false })),
          {
            projectHost: "invalid",
            dbConnection,
            configEnv: {
              SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
              SUPABASE_DB_PASSWORD: "ambient-password",
            },
          },
        );
      }).pipe(
        Effect.tap((r) =>
          Effect.sync(() => {
            expect(r.conn).toEqual({
              host: "aws-0-us-east-1.pooler.supabase.com",
              port: 5432,
              user: `postgres.${ref}`,
              password: "ambient-password",
              database: "postgres",
              sslmode: "require",
              sslrootcertInline: rootCaBundle(),
              suggestionContext: {
                dashboardUrl: "https://supabase.com/dashboard",
                profileName: "supabase",
              },
            });
            expect(r.ref).toEqual(Option.some(ref));
            expect(requests).toEqual([
              { method: "GET", path: `/v1/projects/${ref}/config/database/pooler` },
            ]);
            assertDbConfigDrift(requests, { linked: true, "project-ref": ref });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect(
    "a saved pooler URL for a DIFFERENT project than --project-ref is rejected and the target ref's pooler is fetched",
    () => {
      const linkedRef = "workdirlinkedrefabcd";
      const targetRef = "targetprojectrefabcd";

      const previousFetch = globalThis.fetch;
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const dbConnection = Layer.succeed(DbConnection, {
        connect: () =>
          Effect.die("unexpected connect() — the ambient password path never verify-connects"),
      });
      const fetchMock = Object.assign(
        (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          const method = init?.method ?? (input instanceof Request ? input.method : "GET");
          requests.push({ method, path: url.pathname });

          if (
            method === "GET" &&
            url.pathname === `/v1/projects/${targetRef}/config/database/pooler`
          ) {
            return Promise.resolve(
              new Response(
                JSON.stringify([
                  {
                    identifier: "primary",
                    database_type: "PRIMARY",
                    is_using_scram_auth: true,
                    db_user: "postgres",
                    db_host: "db.example",
                    db_port: 5432,
                    db_name: "postgres",
                    connection_string: `postgres://postgres.${targetRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    connectionString: `postgres://postgres.${targetRef}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                    default_pool_size: null,
                    max_client_conn: null,
                    pool_mode: "transaction",
                  },
                ]),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }

          return Promise.resolve(
            new Response(JSON.stringify({ message: "unexpected request" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        },
        { preconnect: previousFetch.preconnect },
      );

      globalThis.fetch = fetchMock;

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* withWorkdir(
          [`project_id = "${linkedRef}"`, "[db]", "major_version = 15", ""].join("\n"),
        );
        yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "supabase", ".temp", "project-ref"), linkedRef);
        return yield* resolveConnection(
          dir,
          inputFor(
            linkedTarget(targetRef, {
              source: "flag",
              matchesLinkedRef: false,
              poolerUrl: `postgres://postgres.${linkedRef}:saved-workdir-password@stale.pooler.supabase.com:6543/postgres`,
            }),
          ),
          {
            projectHost: "invalid",
            dbConnection,
            flagPassword: "flag-password",
            configEnv: {
              SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
              SUPABASE_DB_PASSWORD: "ambient-password",
            },
          },
        );
      }).pipe(
        Effect.tap((r) =>
          Effect.sync(() => {
            expect(r.conn).toEqual({
              host: "aws-0-us-east-1.pooler.supabase.com",
              port: 5432,
              user: `postgres.${targetRef}`,
              password: "flag-password",
              database: "postgres",
              sslmode: "require",
              sslrootcertInline: rootCaBundle(),
              suggestionContext: {
                dashboardUrl: "https://supabase.com/dashboard",
                profileName: "supabase",
              },
            });
            expect(r.ref).toEqual(Option.some(targetRef));
            expect(requests).toEqual([
              { method: "GET", path: `/v1/projects/${targetRef}/config/database/pooler` },
            ]);
            assertDbConfigDrift(requests, { linked: true, "project-ref": targetRef });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect(
    "an ad-hoc --remote=<ref> with no pooler configured suggests the pooler URL, not re-linking",
    () => {
      const ref = "adhocnopoolerrefabcd";
      const previousFetch = globalThis.fetch;
      const dbConnection = Layer.succeed(DbConnection, {
        connect: () => Effect.die("unexpected connect()"),
      });
      globalThis.fetch = Object.assign(
        (): Promise<Response> =>
          Promise.resolve(
            new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
          ),
        { preconnect: previousFetch.preconnect },
      );

      return Effect.gen(function* () {
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(explicitRefTarget(ref, { matchesLinkedRef: false })),
          {
            projectHost: "invalid",
            dbConnection,
            configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
          },
        );
      }).pipe(
        Effect.flip,
        Effect.tap((error) =>
          Effect.sync(() => {
            expect(error).toMatchObject({
              _tag: "DbConfigIpv6Error",
              remedy: "pooler-url",
              suggestion:
                "Pass the project's connection pooler URL with --remote=<pooler db-url> to connect over IPv4.",
            });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect(
    "the plain --linked path (no --project-ref) keeps the IPv6 error when the API has no pooler config either",
    () => {
      const ref = "plainlinkedrefabcdef";
      const requests: Array<{ readonly method: string; readonly path: string }> = [];

      return Effect.gen(function* () {
        yield* stubManagementApi(requests, (method, path) =>
          method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`
            ? Response.json([])
            : undefined,
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* withWorkdir(
          [`project_id = "${ref}"`, "[db]", "major_version = 15", ""].join("\n"),
        );
        yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "supabase", ".temp", "project-ref"), ref);
        return yield* resolveConnection(dir, inputFor(linkedTarget(ref)), {
          projectHost: "invalid",
          configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        });
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Effect.sync(() => {
            expect(requests).toEqual([
              { method: "GET", path: `/v1/projects/${ref}/config/database/pooler` },
            ]);
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const causeText = Cause.pretty(exit.cause);
              expect(causeText).toContain("DbConfigIpv6Error");
              const error = Cause.findErrorOption(exit.cause);
              expect(Option.isSome(error)).toBe(true);
              if (Option.isSome(error)) {
                expect(error.value).toMatchObject({
                  remedy: "link",
                  suggestion: `Run supabase link --project-ref ${ref} to setup IPv4 connection.`,
                });
              }
            }
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );
});

/** Replaces `globalThis.fetch` for the scope: `respond` answers a request, anything else gets a 404. */
describe("dbConfigResolver (Management API calls)", () => {
  const noDirectConnect = Layer.succeed(DbConnection, {
    connect: () => Effect.die("unexpected connect()"),
  });
  const noApiCalls = (
    requests: ReadonlyArray<{ readonly method: string; readonly path: string }>,
    activeFlags: ActiveFlags,
  ) => {
    expect(requests).toEqual([]);
    expect(
      applicableOperations(
        { status: "mapped", operations: dbConfig.operations, noApiEffectFlags: [] },
        activeFlags,
      ),
    ).toEqual([]);
    assertDbConfigDrift(requests, activeFlags);
  };

  it.effect("--local makes no Management API request and the block declares none", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(dir, inputFor(localTarget));
      expect(r.isLocal).toBe(true);
      noApiCalls(requests, { local: true });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("--db-url makes no Management API request and the block declares none", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(
        dir,
        inputFor(dbUrlTarget("postgres://alice:secret@example.com:6543/appdb")),
      );
      expect(r.isLocal).toBe(false);
      noApiCalls(requests, { "db-url": true });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect(
    "a 403 on the pooler config fails with the IPv6 error when the direct host is unreachable",
    () => {
      const ref = "targetprojectrefabcd";
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      return Effect.gen(function* () {
        yield* stubManagementApi(requests, (method, path) =>
          method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`
            ? Response.json({ message: "Forbidden" }, { status: 403 })
            : undefined,
        );
        const dir = yield* withWorkdir();
        return yield* resolveConnection(
          dir,
          inputFor(explicitRefTarget(ref, { matchesLinkedRef: false })),
          {
            projectHost: "invalid",
            dbConnection: noDirectConnect,
            configEnv: {
              SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
              SUPABASE_DB_PASSWORD: "ambient-password",
            },
          },
        );
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Effect.sync(() => {
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              expect(Cause.pretty(exit.cause)).toContain("DbConfigIpv6Error");
            }
            expect(requests).toEqual([
              { method: "GET", path: `/v1/projects/${ref}/config/database/pooler` },
            ]);
            assertDbConfigDrift(requests, { linked: true, "project-ref": ref });
          }),
        ),
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
      );
    },
  );

  it.effect("a 404 on the pooler config fails with the project-not-found error", () => {
    const ref = "missingprojectrefabc";
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) =>
        method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
      );
      const dir = yield* withWorkdir();
      const error = yield* resolveConnection(
        dir,
        inputFor(explicitRefTarget(ref, { matchesLinkedRef: false })),
        {
          projectHost: "invalid",
          dbConnection: noDirectConnect,
          configEnv: {
            SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
            SUPABASE_DB_PASSWORD: "ambient-password",
          },
        },
      ).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "DbConfigProjectNotFoundError",
        projectRef: "missingprojectrefabc",
        message: "No project missingprojectrefabc was found for this account.",
        suggestion:
          "Check the project ref, or pick the project again with `supabase link`. If it belongs to another account, log in with `supabase login`.",
      });
      expect(requests).toEqual([
        { method: "GET", path: "/v1/projects/missingprojectrefabc/config/database/pooler" },
      ]);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("a 404 on the login role fails with the project-not-found error", () => {
    const ref = "missingprojectrefabc";
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) =>
        method === "POST" && path === `/v1/projects/${ref}/cli/login-role`
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
      );
      const dir = yield* withWorkdir();
      const target = linkedTarget(ref, {
        poolerUrl: `postgres://postgres.${ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      });
      const error = yield* resolveConnection(dir, inputFor(target), {
        projectHost: "invalid",
        dbConnection: noDirectConnect,
        configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "DbConfigProjectNotFoundError",
        projectRef: "missingprojectrefabc",
        message: "No project missingprojectrefabc was found for this account.",
        suggestion:
          "Check the project ref, or pick the project again with `supabase link`. If it belongs to another account, log in with `supabase login`.",
      });
      expect(requests).toEqual([
        { method: "POST", path: "/v1/projects/missingprojectrefabc/network-bans/retrieve" },
        { method: "POST", path: "/v1/projects/missingprojectrefabc/cli/login-role" },
      ]);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("an empty --password still mints a login role", () => {
    const ref = "emptypasswordrefabcd";
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    const session: DbSession = {
      exec: () => Effect.void,
      execBatch: () => Effect.void,
      query: () => Effect.succeed([]),
      extensionExists: () => Effect.succeed(false),
      copyToCsv: () => Effect.succeed(new Uint8Array()),
      queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
    };
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) => {
        if (method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`) {
          return Response.json(primaryPoolerConfigs(ref));
        }
        if (method === "POST" && path === `/v1/projects/${ref}/cli/login-role`) {
          return Response.json(
            { role: "cli_login_role", password: "temporary-role-password", ttl_seconds: 3600 },
            { status: 201 },
          );
        }
        return undefined;
      });
      const dir = yield* withWorkdir();
      const r = yield* resolveConnection(
        dir,
        inputFor(explicitRefTarget(ref, { matchesLinkedRef: false }), {
          password: Option.some(""),
        }),
        {
          projectHost: "invalid",
          dbConnection: Layer.succeed(DbConnection, { connect: () => Effect.succeed(session) }),
          configEnv: {
            SUPABASE_ACCESS_TOKEN: VALID_TOKEN,
            SUPABASE_DB_PASSWORD: "ambient-password",
          },
        },
      );
      expect(r.conn).toMatchObject({
        user: `cli_login_role.${ref}`,
        password: "temporary-role-password",
      });
      expect(requests.map((request) => request.path)).toContain(
        `/v1/projects/${ref}/cli/login-role`,
      );
      assertDbConfigDrift(requests, { linked: true, "project-ref": ref, password: "" });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  for (const forbidden of ["retrieve", "delete"] as const) {
    it.effect(
      `still connects with the login role when the network-ban ${forbidden} is forbidden`,
      () => {
        const ref = "banforbiddenrefabcde";
        const requests: Array<{ readonly method: string; readonly path: string }> = [];
        let connectAttempts = 0;
        const session: DbSession = {
          exec: () => Effect.void,
          execBatch: () => Effect.void,
          query: () => Effect.succeed([]),
          extensionExists: () => Effect.succeed(false),
          copyToCsv: () => Effect.succeed(new Uint8Array()),
          queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
        };
        const dbConnection = Layer.succeed(DbConnection, {
          connect: () =>
            Effect.suspend(() => {
              connectAttempts += 1;
              return connectAttempts <= 3
                ? Effect.fail(new DbConnectError({ message: "password authentication failed" }))
                : Effect.succeed(session);
            }),
        });
        const forbiddenResponse = () => Response.json({ message: "Forbidden" }, { status: 403 });
        let retrieveCalls = 0;
        return Effect.gen(function* () {
          yield* stubManagementApi(requests, (method, path) => {
            if (method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`) {
              return Response.json(primaryPoolerConfigs(ref));
            }
            if (method === "POST" && path === `/v1/projects/${ref}/cli/login-role`) {
              return Response.json(
                { role: "cli_login_role", password: "temporary-role-password", ttl_seconds: 3600 },
                { status: 201 },
              );
            }
            if (method === "POST" && path === `/v1/projects/${ref}/network-bans/retrieve`) {
              retrieveCalls += 1;
              return forbidden === "retrieve"
                ? forbiddenResponse()
                : Response.json({
                    banned_ipv4_addresses: retrieveCalls === 1 ? [] : ["203.0.113.7"],
                  });
            }
            if (method === "DELETE" && path === `/v1/projects/${ref}/network-bans`) {
              return forbiddenResponse();
            }
            return undefined;
          });
          const retries = yield* Queue.unbounded<string>();
          const debugLogger = Layer.succeed(DebugLogger, {
            debug: (message) =>
              message.startsWith("Retry (") ? Queue.offer(retries, message) : Effect.void,
            http: () => Effect.void,
          });
          const dir = yield* withWorkdir();
          const resolved = yield* resolveConnection(
            dir,
            inputFor(explicitRefTarget(ref, { matchesLinkedRef: false }), {
              networkBanRemoval: yield* approval,
            }),
            {
              projectHost: "invalid",
              dbConnection,
              debugLogger,
              configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
            },
          ).pipe(Effect.forkChild({ startImmediately: true }));
          for (let failedConnects = 1; failedConnects <= 3; failedConnects++) {
            yield* Queue.take(retries).pipe(Effect.raceFirst(Fiber.join(resolved)));
            yield* TestClock.adjust("10 seconds");
          }
          const r = yield* Fiber.join(resolved);
          expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
          expect(connectAttempts).toBe(4);
          expect(requests).toContainEqual(
            forbidden === "retrieve"
              ? { method: "POST", path: `/v1/projects/${ref}/network-bans/retrieve` }
              : { method: "DELETE", path: `/v1/projects/${ref}/network-bans` },
          );
          assertDbConfigDrift(requests, { linked: true, "project-ref": ref });
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );
  }
});

describe("dbConfigResolver (container pooler fallback)", () => {
  const ref = "fallbackrefabcdefghi";
  const poolerPath = `/v1/projects/${ref}/config/database/pooler`;
  const loginRolePath = `/v1/projects/${ref}/cli/login-role`;
  const session: DbSession = {
    exec: () => Effect.void,
    execBatch: () => Effect.void,
    query: () => Effect.succeed([]),
    extensionExists: () => Effect.succeed(false),
    copyToCsv: () => Effect.succeed(new Uint8Array()),
    queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
  };
  const connects = Layer.succeed(DbConnection, { connect: () => Effect.succeed(session) });
  const assertFallbackDrift = (
    requests: ReadonlyArray<{ readonly method: string; readonly path: string }>,
    activeFlags: ActiveFlags,
  ) =>
    assertBlockDrift(dbConfigPoolerFallback, {
      activeFlags,
      requests: requests.map((r) => ({
        method: r.method,
        url: `https://api.supabase.com${r.path}`,
      })),
      exact: true,
    });

  it.effect("fetches the pooler config, then mints a login role when no password is set", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) => {
        if (method === "GET" && path === poolerPath)
          return Response.json(primaryPoolerConfigs(ref));
        if (method === "POST" && path === loginRolePath) {
          return Response.json(
            { role: "cli_login_role", password: "temporary-role-password", ttl_seconds: 3600 },
            { status: 201 },
          );
        }
        return undefined;
      });
      const dir = yield* withWorkdir();
      const pooler = yield* resolvePoolerFallback(dir, inputFor(explicitRefTarget(ref)), {
        dbConnection: connects,
        configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
      });
      expect(Option.isSome(pooler)).toBe(true);
      if (Option.isSome(pooler)) {
        expect(pooler.value).toMatchObject({
          host: "aws-0-us-east-1.pooler.supabase.com",
          user: `cli_login_role.${ref}`,
          password: "temporary-role-password",
          sslmode: "require",
          sslrootcertInline: rootCaBundle(),
        });
      }
      expect(requests).toEqual([
        { method: "GET", path: poolerPath },
        { method: "POST", path: `/v1/projects/${ref}/network-bans/retrieve` },
        { method: "POST", path: loginRolePath },
      ]);
      assertFallbackDrift(requests, { linked: true });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect(
    "reports a missing supabase_privileged_role when the login-role mint fails with 42501",
    () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      return Effect.gen(function* () {
        yield* stubManagementApi(requests, (method, path) => {
          if (method === "GET" && path === poolerPath)
            return Response.json(primaryPoolerConfigs(ref));
          if (method === "POST" && path === loginRolePath) {
            return Response.json(
              { message: "Failed to create login role: permission denied to alter role" },
              { status: 400 },
            );
          }
          return undefined;
        });
        const dir = yield* withWorkdir();
        const error = yield* resolvePoolerFallback(dir, inputFor(explicitRefTarget(ref)), {
          dbConnection: connects,
          configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        }).pipe(Effect.flip);
        expect(error._tag).toBe("DbConfigLoginRoleMissingPrivilegedRoleError");
        expect(error).toMatchObject({ suggestion: expect.stringContaining("--password") });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    },
  );

  it.effect("keeps the generic status error for an unrelated login-role 400", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) => {
        if (method === "GET" && path === poolerPath)
          return Response.json(primaryPoolerConfigs(ref));
        if (method === "POST" && path === loginRolePath) {
          return Response.json(
            { message: "42501: permission denied for table x" },
            { status: 400 },
          );
        }
        return undefined;
      });
      const dir = yield* withWorkdir();
      const error = yield* resolvePoolerFallback(dir, inputFor(explicitRefTarget(ref)), {
        dbConnection: connects,
        configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
      }).pipe(Effect.flip);
      expect(error._tag).toBe("DbConfigLoginRoleStatusError");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("fetches the pooler config but mints no login role when a password is set", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) =>
        method === "GET" && path === poolerPath
          ? Response.json(primaryPoolerConfigs(ref))
          : undefined,
      );
      const dir = yield* withWorkdir();
      const pooler = yield* resolvePoolerFallback(
        dir,
        inputFor(explicitRefTarget(ref), { password: Option.some("secret") }),
        { dbConnection: connects, configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN } },
      );
      expect(pooler).toEqual(
        Option.some(expect.objectContaining({ user: `postgres.${ref}`, password: "secret" })),
      );
      expect(requests).toEqual([{ method: "GET", path: poolerPath }]);
      assertFallbackDrift(requests, { linked: true, password: "secret" });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("returns no pooler when the pooler config is forbidden", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) =>
        method === "GET" && path === poolerPath
          ? Response.json({ message: "Forbidden" }, { status: 403 })
          : undefined,
      );
      const dir = yield* withWorkdir();
      const pooler = yield* resolvePoolerFallback(dir, inputFor(explicitRefTarget(ref)), {
        dbConnection: connects,
        configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
      });
      expect(Option.isNone(pooler)).toBe(true);
      expect(requests).toEqual([{ method: "GET", path: poolerPath }]);
      assertFallbackDrift(requests, { linked: true });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect("--local returns no pooler and makes no Management API request", () => {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      const dir = yield* withWorkdir();
      const pooler = yield* resolvePoolerFallback(dir, inputFor(localTarget));
      expect(Option.isNone(pooler)).toBe(true);
      expect(requests).toEqual([]);
      assertFallbackDrift(requests, { local: true });
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });
});

describe("resolveLinkedConn libpq TLS", () => {
  const ref = "cli2753tlsabcdefghij";
  const directHost = `db.${ref}.invalid`;
  const poolerHost = "aws-0-us-east-1.pooler.supabase.com";
  const api = mockCommandPlatformApiService({
    v1: {
      getPoolerConfig: () => Effect.succeed(primaryPoolerConfigs(ref)),
      listAllNetworkBans: () => Effect.succeed({ banned_ipv4_addresses: [] }),
      createLoginRole: () =>
        Effect.succeed({ role: "cli_login_x", password: "temp", ttl_seconds: 3600 }),
    },
  });
  const linkedConnLayer = Layer.mergeAll(
    Platform.layer,
    mockOutput().layer,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({}, { preserveEmptyStrings: true })),
    mockDebugLogger,
    Layer.succeed(CommandPlatformApiFactory, {
      make: CommandPlatformApi.pipe(Effect.provide(api.layer)),
    }),
    Layer.succeed(DbConnection, { connect: () => Effect.die("unexpected connect()") }),
    cliConfigValuesTestLayer,
  );

  const projectWorkdir = (dotenv: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cli-linked-tls-" });
      yield* fs.makeDirectory(path.join(dir, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(dir, "supabase", ".env"), [...dotenv, ""].join("\n"));
      return dir;
    });

  const linkedConn = (
    shellEnv: Readonly<Record<string, string>>,
    opts: {
      readonly workdir?: string;
      readonly reachable?: boolean;
      readonly password?: Option.Option<string>;
      readonly poolerUrl?: string;
      readonly profile?: string;
      readonly projectHost?: string;
    } = {},
  ) =>
    withConfigEnv(
      shellEnv,
      Effect.gen(function* () {
        if (opts.reachable ?? true) yield* withReachableDirectHost(fixtureNet);
        return yield* resolveLinkedConn(
          ref,
          opts.workdir ?? (yield* projectWorkdir([])),
          opts.profile ?? "supabase",
          opts.projectHost ?? "invalid",
          "supabase.com",
          "native",
          opts.password ?? Option.some("secret"),
          {
            networkBans: "require-yes",
            poolerUrl: Option.fromNullishOr(opts.poolerUrl),
            dashboardUrl: "https://supabase.com/dashboard",
          },
        );
      }),
    ).pipe(Effect.scoped);

  const tlsOf = (conn: PgConnInput) => ({
    sslmode: conn.sslmode,
    sslrootcert: conn.sslrootcert,
    sslcert: conn.sslcert,
    sslkey: conn.sslkey,
  });

  it.effect(
    "carries shell PGSSL*/PGCONNECT_TIMEOUT while PGHOST/PGUSER/PGPORT/PGDATABASE cannot retarget",
    () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn({
          PGSSLMODE: "verify-full",
          PGSSLROOTCERT: "/ca.pem",
          PGSSLCERT: "/client.crt",
          PGSSLKEY: "/client.key",
          PGSSLPASSWORD: "keypass",
          PGCONNECT_TIMEOUT: "7",
          PGHOST: "evil.example",
          PGUSER: "not-postgres",
          PGPORT: "1",
          PGDATABASE: "other",
        });
        expect(conn).toEqual({
          host: directHost,
          port: 5432,
          user: "postgres",
          password: "secret",
          database: "postgres",
          sslmode: "verify-full",
          sslrootcert: "/ca.pem",
          sslcert: "/client.crt",
          sslkey: "/client.key",
          sslpassword: "keypass",
          connectTimeoutSeconds: 7,
        });
      }).pipe(Effect.provide(linkedConnLayer)),
  );

  it.effect("leaves TLS unset when no libpq TLS variable is set", () =>
    Effect.gen(function* () {
      const conn = yield* linkedConn({});
      expect(conn).toEqual({
        host: directHost,
        port: 5432,
        user: "postgres",
        password: "secret",
        database: "postgres",
      });
    }).pipe(Effect.provide(linkedConnLayer)),
  );

  it.effect("lets a service-file verify-full beat PGSSLMODE=disable on the direct host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cli-linked-service-" });
      const serviceFile = path.join(dir, "pg_service.conf");
      yield* fs.writeFileString(
        serviceFile,
        "[svc]\nsslmode=verify-full\nsslrootcert=/svc-ca.pem\n",
      );
      const conn = yield* linkedConn({
        PGSERVICE: "svc",
        PGSERVICEFILE: serviceFile,
        PGSSLMODE: "disable",
      });
      expect(tlsOf(conn)).toEqual({
        sslmode: "verify-full",
        sslrootcert: "/svc-ca.pem",
        sslcert: undefined,
        sslkey: undefined,
      });
      expect(conn.host).toBe(directHost);
    }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
  );

  const pinned = { sslmode: "require", sslrootcertInline: rootCaBundle() };
  const serviceFileWith = (content: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cli-linked-service-" });
      const serviceFile = path.join(dir, "pg_service.conf");
      yield* fs.writeFileString(serviceFile, content);
      return { PGSERVICE: "svc", PGSERVICEFILE: serviceFile };
    });
  const hostedPoolerUrl = `postgres://postgres.${ref}:[YOUR-PASSWORD]@${poolerHost}:6543/postgres`;

  describe("Supabase CA pin", () => {
    for (const [profile, projectHost] of [
      ["supabase", "supabase.co"],
      ["supabase-staging", "supabase.red"],
      ["snap", "snapcloud.dev"],
    ] as const) {
      it.effect(`pins the bundled CA on the ${profile} direct host when TLS is unset`, () =>
        Effect.gen(function* () {
          const conn = yield* linkedConn({}, { profile, projectHost });
          expect(conn).toMatchObject({ host: `db.${ref}.${projectHost}`, ...pinned });
        }).pipe(Effect.provide(linkedConnLayer)),
      );
    }

    it.effect("pins the bundled CA on the direct host before minting a login role", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn(
          {},
          { projectHost: "supabase.co", password: Option.some("") },
        );
        expect(conn).toMatchObject({ user: "cli_login_x", password: "temp", ...pinned });
      }).pipe(Effect.provide(linkedConnLayer)),
    );

    it.effect("keeps verify-full with the user's own root cert", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn(
          { PGSSLMODE: "verify-full", PGSSLROOTCERT: "/ca.pem" },
          { projectHost: "supabase.co" },
        );
        expect(conn).toMatchObject({ sslmode: "verify-full", sslrootcert: "/ca.pem" });
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.provide(linkedConnLayer)),
    );

    it.effect("keeps PGSSLMODE=disable", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn({ PGSSLMODE: "disable" }, { projectHost: "supabase.co" });
        expect(conn.sslmode).toBe("disable");
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.provide(linkedConnLayer)),
    );

    it.effect("verifies against a PGSSLROOTCERT with no sslmode instead of the bundled CA", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn(
          { PGSSLROOTCERT: "/ca.pem" },
          { projectHost: "supabase.co" },
        );
        expect(conn).toMatchObject({ sslmode: "require", sslrootcert: "/ca.pem" });
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.provide(linkedConnLayer)),
    );

    it.effect("keeps a service-file sslmode", () =>
      Effect.gen(function* () {
        const env = yield* serviceFileWith("[svc]\nsslmode=require\n");
        const conn = yield* linkedConn(env, { projectHost: "supabase.co" });
        expect(conn.sslmode).toBe("require");
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
    );

    it.effect("pins the bundled CA on the pooler when TLS is unset", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn(
          {},
          { reachable: false, poolerUrl: hostedPoolerUrl, password: Option.some("secret") },
        );
        expect(conn).toMatchObject({ host: poolerHost, ...pinned });
      }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
    );

    it.effect("keeps an explicit sslmode in the saved pooler URL", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn(
          {},
          {
            reachable: false,
            poolerUrl: `${hostedPoolerUrl}?sslmode=disable`,
            password: Option.some("secret"),
          },
        );
        expect(conn.sslmode).toBe("disable");
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
    );

    it.effect("pins the temp-role probe connection through the pooler", () => {
      const probed: Array<PgConnInput> = [];
      const probeSession: DbSession = {
        exec: () => Effect.void,
        execBatch: () => Effect.void,
        query: () => Effect.succeed([]),
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
      };
      return Effect.gen(function* () {
        const conn = yield* linkedConn(
          {},
          { reachable: false, poolerUrl: hostedPoolerUrl, password: Option.some("") },
        );
        expect(probed).toHaveLength(1);
        expect(probed[0]).toMatchObject({
          host: poolerHost,
          user: `cli_login_x.${ref}`,
          ...pinned,
        });
        expect(conn).toMatchObject(pinned);
      }).pipe(
        Effect.scoped,
        Effect.provideService(DbConnection, {
          connect: (conn) => {
            probed.push(conn);
            return Effect.succeed(probeSession);
          },
        }),
        Effect.provide(linkedConnLayer),
      );
    });

    for (const [profile, projectHost] of [
      ["supabase-local", "supabase.red"],
      ["my-profile", "supabase.co"],
    ] as const) {
      it.effect(`does not pin the ${profile} profile`, () =>
        Effect.gen(function* () {
          const conn = yield* linkedConn({}, { profile, projectHost });
          expect(conn.host).toBe(`db.${ref}.${projectHost}`);
          expect(conn.sslmode).toBeUndefined();
          expect(conn.sslrootcertInline).toBeUndefined();
        }).pipe(Effect.provide(linkedConnLayer)),
      );
    }

    it.effect("does not pin a host outside the profile's domains", () =>
      Effect.gen(function* () {
        const conn = yield* linkedConn({}, { profile: "supabase", projectHost: "supabase.red" });
        expect(conn.sslmode).toBeUndefined();
        expect(conn.sslrootcertInline).toBeUndefined();
      }).pipe(Effect.provide(linkedConnLayer)),
    );
  });

  it.effect("names the libpq variables when PGSSLMODE is invalid on a reachable direct host", () =>
    Effect.gen(function* () {
      const error = yield* linkedConn({ PGSSLMODE: "verifyfull" }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(DbConfigLibpqEnvError);
      expect(error.message).toBe(
        "invalid libpq environment: check PGSSLMODE, PGSSLCERT/PGSSLKEY, PGSERVICE/PGSERVICEFILE and PGCONNECT_TIMEOUT",
      );
    }).pipe(Effect.provide(linkedConnLayer)),
  );

  it.effect(
    "still reports the IPv6 error for an invalid PGSSLMODE when the direct host is unreachable and no pooler URL is saved",
    () =>
      Effect.gen(function* () {
        const error = yield* linkedConn({ PGSSLMODE: "verifyfull" }, { reachable: false }).pipe(
          Effect.flip,
        );
        expect(error).toBeInstanceOf(DbConfigIpv6Error);
      }).pipe(Effect.provide(linkedConnLayer)),
  );

  it.effect("reports an invalid PGSSLMODE, not IPv6, when the saved pooler URL is valid", () =>
    Effect.gen(function* () {
      const savedUrl = `postgres://postgres.${ref}:[YOUR-PASSWORD]@${poolerHost}:6543/postgres`;
      const error = yield* linkedConn(
        { PGSSLMODE: "verifyfull" },
        { reachable: false, poolerUrl: savedUrl },
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(DbConfigLibpqEnvError);
    }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
  );

  it.effect("still reports the IPv6 error for a malformed saved pooler URL with a valid env", () =>
    Effect.gen(function* () {
      const error = yield* linkedConn(
        { PGSSLMODE: "verify-full" },
        {
          reachable: false,
          poolerUrl: `postgres://postgres.${ref}@${poolerHost}:notaport/postgres`,
        },
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(DbConfigIpv6Error);
    }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
  );

  it.effect("ignores project .env TLS on the direct host and the saved pooler URL", () =>
    Effect.gen(function* () {
      const savedUrl = `postgres://postgres.${ref}:[YOUR-PASSWORD]@${poolerHost}:6543/postgres`;
      const workdir = yield* projectWorkdir([
        "PGSSLMODE=disable",
        "PGSSLROOTCERT=/ca-from-dotenv.pem",
      ]);
      const shellTls = {
        sslmode: "verify-full",
        sslrootcert: undefined,
        sslcert: undefined,
        sslkey: undefined,
      };
      const direct = yield* linkedConn({ PGSSLMODE: "verify-full" }, { workdir });
      expect(direct.host).toBe(directHost);
      expect(tlsOf(direct)).toEqual(shellTls);
      const pooler = yield* linkedConn(
        { PGSSLMODE: "verify-full" },
        { workdir, reachable: false, poolerUrl: savedUrl },
      );
      expect(pooler.host).toBe(poolerHost);
      expect(tlsOf(pooler)).toEqual(shellTls);
    }).pipe(Effect.scoped, Effect.provide(linkedConnLayer)),
  );

  it.effect("keeps shell TLS settings on the temp login role for a reachable direct host", () =>
    Effect.gen(function* () {
      const conn = yield* linkedConn(
        { PGSSLMODE: "verify-full", PGSSLROOTCERT: "/ca.pem" },
        { password: Option.none() },
      );
      expect(conn).toEqual({
        host: directHost,
        port: 5432,
        user: "cli_login_x",
        password: "temp",
        database: "postgres",
        sslmode: "verify-full",
        sslrootcert: "/ca.pem",
      });
    }).pipe(Effect.provide(linkedConnLayer)),
  );
});

describe("dbConfigResolver.resolveConnection", () => {
  const failureText = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
  const session: DbSession = {
    exec: () => Effect.void,
    execBatch: () => Effect.void,
    query: () => Effect.succeed([]),
    extensionExists: () => Effect.succeed(false),
    copyToCsv: () => Effect.succeed(new Uint8Array()),
    queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
  };

  it.effect("local target connects to the local stack and announces it", () =>
    Effect.gen(function* () {
      const output = mockOutput();
      const dir = yield* withWorkdir(
        ["[db]", "port = 55555", 'password = "hunter2"', ""].join("\n"),
      );
      const r = yield* resolveConnection(dir, inputFor({ kind: "local" }), { output });
      expect(r.conn).toMatchObject({ host: "127.0.0.1", port: 55555, password: "hunter2" });
      expect(r.isLocal).toBe(true);
      expect(r.target).toEqual({ kind: "local" });
      expect(output.stderrText).toBe("Target: local stack (127.0.0.1:55555)\n");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("db-url target announces the host and never the credentials", () =>
    Effect.gen(function* () {
      const output = mockOutput();
      const dir = yield* withWorkdir();
      const url = Redacted.make("postgres://alice:secret@db.example.com:6543/appdb");
      const r = yield* resolveConnection(dir, inputFor({ kind: "db-url", url }), { output });
      expect(r.conn).toMatchObject({ host: "db.example.com", port: 6543, user: "alice" });
      expect(r.isLocal).toBe(false);
      expect(output.stderrText).toBe("Target: custom Postgres (db.example.com:6543)\n");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("a db-url that fails to parse echoes the url with the password redacted", () =>
    Effect.gen(function* () {
      const dir = yield* withWorkdir();
      const url = Redacted.make("postgres://alice:secret@:notaport/appdb");
      const exit = yield* Effect.exit(resolveConnection(dir, inputFor({ kind: "db-url", url })));
      expect(failureText(exit)).toContain("DbConfigParseUrlError");
      expect(failureText(exit)).not.toContain("secret");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  const directTargets: ReadonlyArray<readonly [string, ResolvedTarget]> = [
    ["local", { kind: "local" }],
    [
      "db-url",
      { kind: "db-url", url: Redacted.make("postgres://u:p@db.example.com:5432/postgres") },
    ],
  ];
  for (const [label, target] of directTargets) {
    it.effect(`rejects --password for a ${label} target before announcing it`, () =>
      Effect.gen(function* () {
        const output = mockOutput();
        const dir = yield* withWorkdir();
        const exit = yield* Effect.exit(
          resolveConnection(dir, inputFor(target, { password: Option.some("pw") }), { output }),
        );
        expect(failureText(exit)).toContain("TargetPasswordConflictError");
        expect(output.stderrText).toBe("");
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );

    it.effect(`accepts an empty --password for a ${label} target`, () =>
      Effect.gen(function* () {
        const dir = yield* withWorkdir();
        yield* resolveConnection(dir, inputFor(target, { password: Option.some("") }));
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );
  }

  it.effect("a linked target that matches the linked workdir reuses the saved pooler URL", () => {
    const ref = "savedpoolerrefabcdef";
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* withWorkdir();
      yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
      const output = mockOutput();
      const target = linkedTarget(ref, {
        poolerUrl: `postgres://postgres.${ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      });
      const r = yield* resolveConnection(dir, inputFor(target, { password: Option.some("pw") }), {
        projectHost: "invalid",
        output,
      });
      expect(r.conn).toMatchObject({
        host: "aws-0-us-east-1.pooler.supabase.com",
        user: `postgres.${ref}`,
        password: "pw",
      });
      expect(r.ref).toEqual(Option.some(ref));
      expect(r.target).toEqual(target);
      expect(requests).toEqual([]);
      expect(output.stderrText).toBe("");
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  it.effect(
    "a linked target with no saved pooler URL fetches the pooler config from the API",
    () => {
      const ref = "bareremoterefabcdefg";
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      return Effect.gen(function* () {
        yield* stubManagementApi(requests, (method, path) =>
          method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`
            ? Response.json(primaryPoolerConfigs(ref))
            : undefined,
        );
        const dir = yield* withWorkdir();
        const r = yield* resolveConnection(
          dir,
          inputFor(linkedTarget(ref), { password: Option.some("pw") }),
          { projectHost: "invalid", configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN } },
        );
        expect(r.conn).toMatchObject({
          host: "aws-0-us-east-1.pooler.supabase.com",
          user: `postgres.${ref}`,
          password: "pw",
        });
        expect(requests).toEqual([
          { method: "GET", path: `/v1/projects/${ref}/config/database/pooler` },
        ]);
        assertDbConfigDrift(requests, { remote: true });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    },
  );

  const unusableTokens: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["no access token", { SUPABASE_NO_KEYRING: "1" }],
    [
      "a malformed access token",
      { SUPABASE_NO_KEYRING: "1", SUPABASE_ACCESS_TOKEN: "not-a-token" },
    ],
  ];
  for (const [label, configEnv] of unusableTokens) {
    it.effect(
      `a linked target with a password and ${label} keeps the IPv6 error and makes no API request`,
      () => {
        const ref = "tokenlessrefabcdefgh";
        const requests: Array<{ readonly method: string; readonly path: string }> = [];
        return Effect.gen(function* () {
          yield* stubManagementApi(requests, () => undefined);
          const dir = yield* withWorkdir();
          return yield* resolveConnection(
            dir,
            inputFor(linkedTarget(ref), { password: Option.some("pw") }),
            { projectHost: "invalid", configEnv },
          );
        }).pipe(
          Effect.flip,
          Effect.tap((error) =>
            Effect.sync(() => {
              expect(error).toMatchObject({
                _tag: "DbConfigIpv6Error",
                remedy: "link",
                suggestion: `Run supabase link --project-ref ${ref} to setup IPv4 connection.`,
              });
              expect(requests).toEqual([]);
            }),
          ),
          Effect.scoped,
          Effect.provide([Platform.layer, Platform.cryptoLayer]),
        );
      },
    );
  }

  it.effect("a linked target that is not the linked workdir ignores the saved pooler URL", () => {
    const linkedRef = "abcdefghijklmnopqrst";
    const ref = "otherpoolerrefabcdef";
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, (method, path) =>
        method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`
          ? Response.json(primaryPoolerConfigs(ref))
          : undefined,
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* withWorkdir();
      yield* fs.makeDirectory(path.join(dir, "supabase", ".temp"), { recursive: true });
      const r = yield* resolveConnection(
        dir,
        inputFor(
          linkedTarget(ref, {
            source: "flag",
            matchesLinkedRef: false,
            poolerUrl: `postgres://postgres.${linkedRef}:[YOUR-PASSWORD]@stale.pooler.supabase.com:6543/postgres`,
          }),
          { password: Option.some("pw") },
        ),
        { projectHost: "invalid", configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN } },
      );
      expect(r.conn).toMatchObject({
        host: "aws-0-us-east-1.pooler.supabase.com",
        user: `postgres.${ref}`,
      });
      expect(requests).toEqual([
        { method: "GET", path: `/v1/projects/${ref}/config/database/pooler` },
      ]);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
  });

  describe("network bans on the temporary login role", () => {
    const ref = "banrecoveryrefabcdef";
    const bannedRequests = (
      requests: Array<{ readonly method: string; readonly path: string }>,
      bans: ReadonlyArray<string>,
      failing?: "retrieve" | "delete",
      options: {
        readonly baseline?: ReadonlyArray<string> | "fail";
        readonly deleteBodies?: Array<unknown>;
      } = {},
    ) => {
      let retrieveCalls = 0;
      return stubManagementApi(requests, (method, path, body) => {
        if (method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`) {
          return Response.json(primaryPoolerConfigs(ref));
        }
        if (method === "POST" && path === `/v1/projects/${ref}/cli/login-role`) {
          return Response.json(
            { role: "cli_login_role", password: "temporary-role-password", ttl_seconds: 3600 },
            { status: 201 },
          );
        }
        if (method === "POST" && path === `/v1/projects/${ref}/network-bans/retrieve`) {
          retrieveCalls += 1;
          const baseline = options.baseline ?? [];
          return failing === "retrieve" || (retrieveCalls === 1 && baseline === "fail")
            ? Response.json({ message: "listing broke" }, { status: 500 })
            : Response.json({
                banned_ipv4_addresses: retrieveCalls === 1 ? baseline : bans,
              });
        }
        if (method === "DELETE" && path === `/v1/projects/${ref}/network-bans`) {
          options.deleteBodies?.push(JSON.parse(String(body)));
          return failing === "delete"
            ? Response.json({ message: "removal broke" }, { status: 500 })
            : Response.json({});
        }
        return undefined;
      });
    };
    const failingConnect = (
      failures: number,
      failure: (cfg: PgConnInput) => DbConnectError = () =>
        new DbConnectError({ message: "password authentication failed" }),
    ) => {
      const attempts = { count: 0 };
      const layer = Layer.succeed(DbConnection, {
        connect: (cfg) =>
          Effect.suspend(() => {
            attempts.count += 1;
            return attempts.count <= failures ? Effect.fail(failure(cfg)) : Effect.succeed(session);
          }),
      });
      return { attempts, layer };
    };
    const driverFailure = (code: string, message: string) => (cfg: PgConnInput) =>
      toConnectError(cfg, false, Object.assign(new Error(message), { code }));
    const forkResolve = (
      input: DbConnectionInput,
      connection: Layer.Layer<DbConnection>,
      output?: ReturnType<typeof mockOutput>,
    ) =>
      Effect.gen(function* () {
        const retries = yield* Queue.unbounded<string>();
        const debugLogger = Layer.succeed(DebugLogger, {
          debug: (message) =>
            message.startsWith("Retry (") ? Queue.offer(retries, message) : Effect.void,
          http: () => Effect.void,
        });
        const dir = yield* withWorkdir();
        const fiber = yield* resolveConnection(dir, input, {
          projectHost: "invalid",
          dbConnection: connection,
          debugLogger,
          configEnv: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
          output,
        }).pipe(Effect.forkChild({ startImmediately: true }));
        const advance = (retryMessages: number) =>
          Effect.gen(function* () {
            for (let seen = 1; seen <= retryMessages; seen++) {
              yield* Queue.take(retries).pipe(Effect.raceFirst(Fiber.join(fiber)));
              yield* TestClock.adjust("1 minute");
            }
          });
        return { fiber, advance };
      });

    it.effect.each([{ matchesLinkedRef: false }, { matchesLinkedRef: true }])(
      "reports the listed bans and names the project once the retries run out and removes nothing (matchesLinkedRef: $matchesLinkedRef)",
      ({ matchesLinkedRef }) => {
        const requests: Array<{ readonly method: string; readonly path: string }> = [];
        const connection = failingConnect(Number.POSITIVE_INFINITY);
        return Effect.gen(function* () {
          yield* bannedRequests(requests, ["203.0.113.7", "198.51.100.2"]);
          const { fiber, advance } = yield* forkResolve(
            inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef })),
            connection.layer,
          );
          yield* advance(8);
          const exit = yield* Fiber.await(fiber);
          expect(failureText(exit)).toContain("LinkedDbNetworkBannedError");
          const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
          expect(error).toEqual(
            Option.some(
              expect.objectContaining({
                message: expect.stringContaining("203.0.113.7, 198.51.100.2"),
                suggestion: `Re-run with --yes to remove them, or run supabase network-bans remove --db-unban-ip 203.0.113.7,198.51.100.2 --experimental --yes --remote=${ref}`,
              }),
            ),
          );
          expect(connection.attempts.count).toBe(9);
          expect(requests.some((request) => request.method === "DELETE")).toBe(false);
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect(
      "keeps looking for bans when the dial fails, as a ban surfaces as a dial failure",
      () => {
        const requests: Array<{ readonly method: string; readonly path: string }> = [];
        const connection = failingConnect(
          Number.POSITIVE_INFINITY,
          driverFailure("ETIMEDOUT", "connect ETIMEDOUT 203.0.113.9:6543"),
        );
        return Effect.gen(function* () {
          yield* bannedRequests(requests, ["203.0.113.7"]);
          const { fiber, advance } = yield* forkResolve(
            inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
            connection.layer,
          );
          yield* advance(8);
          const exit = yield* Fiber.await(fiber);
          expect(failureText(exit)).toContain("LinkedDbNetworkBannedError");
          expect(connection.attempts.count).toBe(9);
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect("fails at once on a rejected server certificate and names the CA setting", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(
        Number.POSITIVE_INFINITY,
        driverFailure("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain"),
      );
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "DbConfigConnectTempRoleError",
              message: expect.stringContaining("tls error (self-signed certificate"),
              suggestion: SUGGEST_CA_VERIFICATION,
            }),
          ),
        );
        expect(SUGGEST_CA_VERIFICATION).not.toBe(SUGGEST_ENV_VAR);
        expect(connection.attempts.count).toBe(1);
        expect(requests.filter((request) => request.path.includes("network-bans"))).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("stops retrying authentication failures once the certificate is rejected", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY, (cfg) =>
        connection.attempts.count <= 2
          ? new DbConnectError({ message: "password authentication failed" })
          : driverFailure("CERT_HAS_EXPIRED", "certificate has expired")(cfg),
      );
      return Effect.gen(function* () {
        yield* bannedRequests(requests, []);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        yield* advance(2);
        const exit = yield* Fiber.await(fiber);
        expect(failureText(exit)).toContain("DbConfigConnectTempRoleError");
        expect(connection.attempts.count).toBe(3);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("fails at once on an IP rejected by network restrictions and lists no bans", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(
        Number.POSITIVE_INFINITY,
        () =>
          new DbConnectError({
            message: "failed to connect to postgres: Address not in tenant allow_list",
            networkRestricted: true,
          }),
      );
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "DbConfigConnectTempRoleError",
              message: expect.stringContaining("Address not in tenant allow_list"),
              suggestion: `${SUGGEST_NETWORK_RESTRICTIONS}\nhttps://supabase.com/dashboard/project/_/database/settings`,
            }),
          ),
        );
        expect(connection.attempts.count).toBe(1);
        expect(requests.filter((request) => request.path.includes("network-bans"))).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("retries a plain authentication failure to the end and lists no ban", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, []);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        expect(failureText(exit)).toContain("DbConfigConnectTempRoleError");
        expect(connection.attempts.count).toBe(9);
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("connects without removing bans that are not blocking the caller", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(3);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        yield* advance(3);
        const r = yield* Fiber.join(fiber);
        expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
        expect(connection.attempts.count).toBe(4);
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("keeps retrying without removing anything when no ban is listed", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(3);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, []);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        yield* advance(3);
        const r = yield* Fiber.join(fiber);
        expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
        expect(connection.attempts.count).toBe(4);
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("removes the bans and says so once the caller holds a --yes approval", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(3);
      const output = mockOutput();
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
          output,
        );
        yield* advance(3);
        const r = yield* Fiber.join(fiber);
        expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
        expect(connection.attempts.count).toBe(4);
        expect(requests).toContainEqual({
          method: "DELETE",
          path: `/v1/projects/${ref}/network-bans`,
        });
        expect(output.stderrText).toContain("Removing network bans (203.0.113.7)...\n");
        assertDbConfigDrift(requests, { linked: true, "project-ref": ref });
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("never removes bans on a dry run, even under a --yes approval", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7", "198.51.100.2"]);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
            dryRun: true,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "LinkedDbNetworkBannedError",
              message:
                "Network bans (203.0.113.7, 198.51.100.2) may be blocking the connection. A dry run never removes them.",
              suggestion: `Run supabase network-bans remove --db-unban-ip 203.0.113.7,198.51.100.2 --experimental --yes --remote=${ref}, then re-run the dry run.`,
            }),
          ),
        );
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("connects on a dry run under --yes without removing the listed bans", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(4);
      const output = mockOutput();
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
            dryRun: true,
          }),
          connection.layer,
          output,
        );
        yield* advance(4);
        const r = yield* Fiber.join(fiber);
        expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
        expect(
          requests.filter((request) => request.path.endsWith("/network-bans/retrieve")).length,
        ).toBeGreaterThan(1);
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
        expect(output.stderrText).not.toContain("Removing network bans");
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("does not remove bans for an approval obtained by prompting", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      // The brand is type-only; only the consent module mints tokens in production.
      const promptApproval = Option.some({
        action: "Push",
        via: "prompt",
      } as HostedMutationConsent);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"]);
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: promptApproval,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        expect(failureText(exit)).toContain("LinkedDbNetworkBannedError");
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect(
      "reports the removal failure, not a --yes hint, when removal keeps failing under --yes",
      () => {
        const requests: Array<{ readonly method: string; readonly path: string }> = [];
        const connection = failingConnect(Number.POSITIVE_INFINITY);
        return Effect.gen(function* () {
          yield* bannedRequests(requests, ["203.0.113.7"], "delete");
          const { fiber, advance } = yield* forkResolve(
            inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
              networkBanRemoval: yield* approval,
            }),
            connection.layer,
          );
          yield* advance(8);
          const exit = yield* Fiber.await(fiber);
          const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
          expect(error).toEqual(
            Option.some(
              expect.objectContaining({
                _tag: "DbConfigUnbanStatusError",
                status: 500,
                message: expect.stringContaining("unexpected remove bans status 500"),
              }),
            ),
          );
          expect(failureText(exit)).not.toContain("--yes");
          expect(connection.attempts.count).toBe(9);
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect("reports the connection error when listing keeps failing under --yes", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, [], "retrieve");
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        expect(failureText(exit)).toContain("DbConfigConnectTempRoleError");
        expect(failureText(exit)).not.toContain("--yes");
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("keeps a failed removal when a later listing fails under --yes", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      let listCalls = 0;
      return Effect.gen(function* () {
        yield* stubManagementApi(requests, (method, path) => {
          if (method === "GET" && path === `/v1/projects/${ref}/config/database/pooler`) {
            return Response.json(primaryPoolerConfigs(ref));
          }
          if (method === "POST" && path === `/v1/projects/${ref}/cli/login-role`) {
            return Response.json(
              { role: "cli_login_role", password: "temporary-role-password", ttl_seconds: 3600 },
              { status: 201 },
            );
          }
          if (method === "POST" && path === `/v1/projects/${ref}/network-bans/retrieve`) {
            listCalls += 1;
            return listCalls <= 2
              ? Response.json({ banned_ipv4_addresses: listCalls === 1 ? [] : ["203.0.113.7"] })
              : Response.json({ message: "listing broke" }, { status: 500 });
          }
          if (method === "DELETE" && path === `/v1/projects/${ref}/network-bans`) {
            return Response.json({ message: "removal broke" }, { status: 500 });
          }
          return undefined;
        });
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        expect(failureText(exit)).toContain("DbConfigUnbanStatusError");
        expect(listCalls).toBeGreaterThan(1);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("removes only the bans that appeared while connecting under a --yes approval", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const deleteBodies: Array<unknown> = [];
      const connection = failingConnect(3);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["198.51.100.2", "203.0.113.7"], undefined, {
          baseline: ["198.51.100.2"],
          deleteBodies,
        });
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
        );
        yield* advance(3);
        const r = yield* Fiber.join(fiber);
        expect(r.conn).toMatchObject({ user: `cli_login_role.${ref}` });
        expect(deleteBodies).toEqual([
          expect.objectContaining({ ipv4_addresses: ["203.0.113.7"] }),
        ]);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("never removes bans that were already there under --yes and names them", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7", "198.51.100.2"], undefined, {
          baseline: ["203.0.113.7", "198.51.100.2"],
        });
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "LinkedDbNetworkBannedError",
              message:
                "Network bans (203.0.113.7, 198.51.100.2) may be blocking the connection. They were already on the project before this command connected, so it does not remove them.",
              suggestion: `If they should be lifted, run supabase network-bans remove --db-unban-ip 203.0.113.7,198.51.100.2 --experimental --yes --remote=${ref}`,
            }),
          ),
        );
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("removes nothing under --yes when the bans could not be listed up front", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["203.0.113.7"], undefined, { baseline: "fail" });
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false }), {
            networkBanRemoval: yield* approval,
          }),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "LinkedDbNetworkBannedError",
              message:
                "Network bans (203.0.113.7) may be blocking the connection. This command could not list the bans before it connected, so it does not remove any.",
              suggestion: `If they should be lifted, run supabase network-bans remove --db-unban-ip 203.0.113.7 --experimental --yes --remote=${ref}`,
            }),
          ),
        );
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("asks for --yes naming only the bans that appeared while connecting", () => {
      const requests: Array<{ readonly method: string; readonly path: string }> = [];
      const connection = failingConnect(Number.POSITIVE_INFINITY);
      return Effect.gen(function* () {
        yield* bannedRequests(requests, ["198.51.100.2", "203.0.113.7"], undefined, {
          baseline: ["198.51.100.2"],
        });
        const { fiber, advance } = yield* forkResolve(
          inputFor(linkedTarget(ref, { source: "flag", matchesLinkedRef: false })),
          connection.layer,
        );
        yield* advance(8);
        const exit = yield* Fiber.await(fiber);
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        expect(error).toEqual(
          Option.some(
            expect.objectContaining({
              _tag: "LinkedDbNetworkBannedError",
              message:
                "Network bans (203.0.113.7) may be blocking the connection. Removing them clears every listed address, so it needs --yes.",
              suggestion: `Re-run with --yes to remove them, or run supabase network-bans remove --db-unban-ip 203.0.113.7 --experimental --yes --remote=${ref}`,
            }),
          ),
        );
        expect(requests.some((request) => request.method === "DELETE")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });
  });
});
