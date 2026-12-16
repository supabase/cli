import { ProjectRefResolver } from "../../config/project-ref.service.ts";
import { commandTargetLayer } from "../../shared/output/command-target.layer.ts";
import { legacyProjectStateLayer } from "../../shared/config/legacy-project-state.layer.ts";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { holdLock } from "@supabase/stack/effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schedule,
} from "effect";

import {
  mockAnalytics,
  mockBrowser,
  mockOutput,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
} from "../../../tests/helpers/mocks.ts";
import {
  type ApiHandler,
  VALID_REF,
  jsonResponse,
  mockCommandSettings,
  mockCommandCredentialsTracked,
  mockLinkedProjectCacheTracked,
  mockLoginApi,
  mockLoginCrypto,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEnvVar,
} from "../../../tests/helpers/command-mocks.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  NetworkIdFlag,
  WorkdirFlag,
  YesFlag,
  OutputFlag,
} from "../../command-internal/global-flags.ts";
import { configValuesLayer, flagInput } from "../../../tests/helpers/config-values-layer.ts";
import { describeHostedConsent } from "../../../tests/helpers/hosted-consent.ts";
import { CliConfigFlagInputs, makeCliConfigFlagInputs } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import { readProjectLink } from "../../shared/config/project-link.ts";
import {
  type ProjectStateMode,
  softProjectStateMode,
} from "../../shared/config/project-state-mode.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { DbConnectError, DbExecError } from "../../command-internal/db-connection.errors.ts";
import { resolveHostsOverHttps } from "../../command-internal/db-dns.ts";
import { toConnectError } from "../../command-internal/db-connection.sql-pg.layer.ts";
import { DbConnection, type PgConnInput } from "../../command-internal/db-connection.service.ts";
import { rootCaBundle } from "../../command-internal/supabase-tls.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { TargetPolicy } from "../../command-internal/target/target-policy.ts";
import { TemplateService, type StarterTemplate } from "./bootstrap.templates.ts";
import { bootstrap } from "./bootstrap.handler.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const FAST_BACKOFF = Schedule.exponential("1 milli");

const CREATED = {
  id: VALID_REF,
  ref: VALID_REF,
  organization_id: "org-1",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  created_at: "2026-01-01T00:00:00Z",
  status: "COMING_UP",
};

const ORGS = [{ id: "org-1", slug: "acme", name: "Acme Inc" }];

const API_KEYS = [
  { name: "anon", api_key: "anon-key" },
  { name: "service_role", api_key: "svc-key" },
];

const HEALTHY = [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }];

const tempRoot = useTempWorkdir("supabase-bootstrap-int-");

const NEXTJS_TEMPLATE: StarterTemplate = {
  name: "nextjs",
  description: "Next.js starter.",
  url: "https://github.com/supabase/supabase/tree/master/examples/nextjs",
  start: "npm ci && npm run dev",
};

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly workdir?: Option.Option<string>;
  readonly yes?: boolean;
  readonly stdinIsTty?: boolean;
  readonly loggedIn?: boolean;
  readonly debug?: boolean;
  readonly samples?: ReadonlyArray<StarterTemplate>;
  readonly apiKeysFailTimes?: number;
  readonly pushConnectFailTimes?: number;
  readonly pushConnectFailure?: unknown;
  readonly pushConnectNonRetryable?: boolean;
  readonly failMigrationExec?: boolean;
  /**
   * When `false`, the pooler-config route reports no PRIMARY pooler, so `linkServicesCore` never
   * writes `<workdir>/supabase/.temp/pooler-url` and `resolveLinkedConn` has no pooler URL to
   * fall back to.
   */
  readonly poolerAvailable?: boolean;
  readonly health?: { readonly status: number; readonly body: unknown };
  readonly promptTextResponses?: ReadonlyArray<string>;
  readonly promptConfirmResponses?: ReadonlyArray<boolean>;
  readonly promptPasswordResponses?: ReadonlyArray<string>;
  /** The `--password` flag value the command binds; `null` for no flag, default `"s3cret"`. */
  readonly password?: string | null;
  /** Raw `SUPABASE_WORKDIR` the settings captured; used verbatim, so no prompt fires. */
  readonly workdirEnvValue?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The cwd the handler sees; defaults to the workdir's parent. */
  readonly cwd?: string;
}

function bootstrapApiHandler(opts: SetupOpts) {
  let apiKeysCalls = 0;
  const createBodies: Array<unknown> = [];
  const handler: ApiHandler = (request, recorded) => {
    const url = recorded.urlWithParams;
    if (recorded.method === "POST" && /\/v1\/projects(\?|$)/.test(url)) {
      createBodies.push(recorded.body);
      return Effect.succeed(jsonResponse(request, 201, CREATED));
    }
    if (url.includes("/api-keys")) {
      apiKeysCalls += 1;
      // 403 (not 5xx) so the api client's internal 5xx retry does not absorb it,
      // forcing the bootstrap-level backoff to drive the retry.
      if (apiKeysCalls <= (opts.apiKeysFailTimes ?? 0)) {
        return Effect.succeed(jsonResponse(request, 403, { message: "not ready" }));
      }
      return Effect.succeed(jsonResponse(request, 200, API_KEYS));
    }
    if (url.includes("/health")) {
      const health = opts.health ?? { status: 200, body: HEALTHY };
      return Effect.succeed(jsonResponse(request, health.status, health.body));
    }
    if (url.includes("/v1/organizations")) {
      return Effect.succeed(jsonResponse(request, 200, ORGS));
    }
    // Pooler config: the test's direct db host is never reachable, so `resolveLinkedConn` always
    // falls back to the IPv4 pooler. `linkServicesCore`'s `linkPooler` step fetches this route
    // and saves it to `<workdir>/supabase/.temp/pooler-url`, which the fallback then reads.
    if (recorded.method === "GET" && url.includes("/config/database/pooler")) {
      if (opts.poolerAvailable === false) {
        return Effect.succeed(jsonResponse(request, 200, []));
      }
      return Effect.succeed(
        jsonResponse(request, 200, [
          {
            identifier: "primary",
            database_type: "PRIMARY",
            is_using_scram_auth: true,
            db_user: "postgres",
            db_host: "db.example",
            db_port: 5432,
            db_name: "postgres",
            connection_string: `postgres://postgres.${CREATED.ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
            connectionString: `postgres://postgres.${CREATED.ref}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
            default_pool_size: null,
            max_client_conn: null,
            pool_mode: "transaction",
          },
        ]),
      );
    }
    // storage/tenant version probes — best-effort, ignored.
    return Effect.succeed(jsonResponse(request, 404, {}));
  };
  return { handler, createBodies, apiKeyCalls: () => apiKeysCalls };
}

function fakeDbConnection(opts: SetupOpts) {
  // The scratch/downloaded-template fixtures never scaffold migrations/seed.sql/roles.sql, so
  // `dbPushCore` reaches the "up to date" short-circuit right after connecting.
  const pushConnectCalls: Array<PgConnInput> = [];
  let rolesExecCount = 0;
  let migrationExecCount = 0;
  const dbConnectionLayer = Layer.succeed(DbConnection, {
    connect: (conn: PgConnInput) =>
      Effect.suspend(() => {
        pushConnectCalls.push(conn);
        // Fails the first N connect attempts (retry coverage for the push step's own retry
        // wrap), succeeding after, mirroring `apiKeysFailTimes` above.
        if (pushConnectCalls.length <= (opts.pushConnectFailTimes ?? 0)) {
          return Effect.fail(
            opts.pushConnectFailure === undefined
              ? new DbConnectError({
                  message: "connection refused",
                  retryable: opts.pushConnectNonRetryable !== true,
                })
              : opts.pushConnectFailure instanceof DbConnectError
                ? opts.pushConnectFailure
                : toConnectError(conn, false, opts.pushConnectFailure),
          );
        }
        return Effect.succeed({
          extensionExists: () => Effect.succeed(false),
          copyToCsv: () => Effect.succeed(new Uint8Array()),
          queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
          exec: () => Effect.void,
          execBatch: (statements) => {
            if (statements.some(({ sql }) => sql.includes("create role app"))) {
              rolesExecCount += 1;
            }
            if (statements.some(({ sql }) => sql.includes("create table t"))) {
              migrationExecCount += 1;
              if (opts.failMigrationExec) {
                return Effect.fail(
                  new DbExecError({
                    message: "migration failed",
                    statementIndex: 0,
                  }),
                );
              }
            }
            return Effect.void;
          },
          query: () => Effect.succeed([]),
        });
      }),
  });
  return {
    dbConnectionLayer,
    pushConnectCalls,
    rolesExecCount: () => rolesExecCount,
    migrationExecCount: () => migrationExecCount,
  };
}

function setup(path: Path.Path, opts: SetupOpts = {}) {
  const out = mockOutput({
    format: opts.format ?? "text",
    promptTextResponses: opts.promptTextResponses,
    promptConfirmResponses: opts.promptConfirmResponses,
    promptPasswordResponses: opts.promptPasswordResponses,
  });
  const telemetry = mockTelemetryStateTracked();
  const linkedCache = mockLinkedProjectCacheTracked();
  const analytics = mockAnalytics();
  const credentials = mockCommandCredentialsTracked();

  const { handler, createBodies, apiKeyCalls } = bootstrapApiHandler(opts);
  const api = mockCommandPlatformApi({ handler });

  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    workdirEnvValue: opts.workdirEnvValue,
    projectHost: "supabase.co",
    accessToken: opts.loggedIn === false ? Option.none() : undefined,
  });
  const password = opts.password === undefined ? "s3cret" : opts.password;
  const configProvider = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord(opts.env ?? {}, { preserveEmptyStrings: true }),
  );
  const configValues = cliConfigValuesLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BunServices.layer,
        out.layer,
        configProvider,
        Layer.succeed(
          CliConfigFlagInputs,
          makeCliConfigFlagInputs(
            password === null ? [] : [flagInput("linkedDb.password", "password", password)],
          ),
        ),
      ),
    ),
  );

  const samples = opts.samples ?? [];
  const downloads: Array<{ url: string; targetDir: string }> = [];
  const templateLayer = Layer.succeed(TemplateService, {
    listSamples: Effect.succeed(samples),
    download: (url: string, targetDir: string) =>
      Effect.sync(() => {
        downloads.push({ url, targetDir });
      }),
  });

  const { dbConnectionLayer, pushConnectCalls, rolesExecCount, migrationExecCount } =
    fakeDbConnection(opts);
  const loginApi = mockLoginApi({ gotrueId: "gotrue-user" });
  const loginCrypto = mockLoginCrypto();

  const layer = Layer.mergeAll(
    BunServices.layer,
    legacyProjectStateLayer.pipe(Layer.provide(BunServices.layer)),
    out.layer,
    Layer.mock(ProjectRefResolver, {}),
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    api.layer,
    api.factoryLayer,
    api.httpClientLayer,
    cliSettings,
    mockTty({ stdinIsTty: opts.stdinIsTty ?? true, stdoutIsTty: false }),
    // By default cwd differs from the workdir so the "Using workdir" line prints.
    mockRuntimeInfo({ cwd: opts.cwd ?? path.dirname(tempRoot.current) }),
    telemetry.layer,
    linkedCache.layer,
    analytics.layer,
    credentials.layer,
    templateLayer,
    dbConnectionLayer,
    loginApi.layer,
    loginCrypto.layer,
    mockBrowser,
    mockStdin(opts.stdinIsTty ?? true),
    Layer.succeed(OutputFlag, Option.none()),
    Layer.succeed(WorkdirFlag, opts.workdir ?? Option.some(tempRoot.current)),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(TargetPolicy, { group: "account", consent: "yes" }),
    Layer.succeed(DebugFlag, opts.debug ?? false),
    Layer.succeed(DnsResolverFlag, "native"),
    Layer.succeed(NetworkIdFlag, Option.none()),
    Layer.succeed(CliArgs, { args: [] }),
    debugLoggerLayer.pipe(Layer.provide(Layer.succeed(DebugFlag, opts.debug ?? false))),
    configProvider,
    configValues,
  );

  return {
    layer,
    out,
    telemetry,
    linkedCache,
    analytics,
    credentials,
    api,
    workdir: tempRoot.current,
    downloads,
    createBodies,
    pushConnectCalls,
    rolesExecCount,
    migrationExecCount,
    loginApi,
    get apiKeysCalls() {
      return apiKeyCalls();
    },
  };
}

function flags(overrides: Partial<BootstrapFlags> = {}): BootstrapFlags {
  return {
    template: Option.none(),
    remote: Option.none(),
    projectRef: Option.none(),
    newProject: false,
    templateSha: Option.none(),
    password: Option.some("s3cret"),
    ...overrides,
  };
}

describe("bootstrap integration", () => {
  it.live("bootstraps the scratch template into the workdir (blank init, logged in)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path);
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(true);
      expect(
        yield* fs.readFileString(path.join(s.workdir, "supabase", ".temp", "project-ref")),
      ).toBe(VALID_REF);
      const env = yield* fs.readFileString(path.join(s.workdir, ".env"));
      expect(env).toContain('SUPABASE_ANON_KEY="anon-key"');
      expect(env).toContain("SUPABASE_URL=");
      expect(env).toContain("POSTGRES_URL=");
      expect(s.out.stderrText).toContain("Using workdir");
      expect(s.out.stderrText).toContain("Created a new project at");
      expect(s.out.stderrText).toContain("To start your app:");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live(
    "scratch scaffolding writes the stack-opt-in template when SUPABASE_EXPERIMENTAL_STACK_ENABLED=1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const s = setup(path, { env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" } });
        yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        );
        const content = yield* fs.readFileString(path.join(s.workdir, "supabase", "config.jsonc"));
        expect(content).toMatch(/"stack": \{[^}]*"enabled": true/);
        expect(content).not.toMatch(/^\s*"port": 54321,?$/m);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live(
    "links through supabase/.link.json instead of .temp when SUPABASE_EXPERIMENTAL_STACK_ENABLED=1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const s = setup(path, { env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" } });
        const cacheModes: Array<ProjectStateMode> = [];
        const modeRecordingCache = Layer.succeed(LinkedProjectCache, {
          cache: () => softProjectStateMode.pipe(Effect.map((mode) => void cacheModes.push(mode))),
        });
        yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(Layer.merge(s.layer, modeRecordingCache)),
        );
        expect(cacheModes).toEqual(["stack"]);
        const link = yield* readProjectLink(s.workdir);
        expect(Option.getOrThrow(link)).toMatchObject({
          project: {
            ref: VALID_REF,
            name: CREATED.name,
            organization_id: CREATED.organization_id,
            organization_slug: CREATED.organization_slug,
          },
          active_branch: {
            ref: VALID_REF,
            pooler_url: expect.stringContaining("pooler.supabase.com"),
          },
        });
        expect(yield* fs.exists(path.join(s.workdir, "supabase", ".temp"))).toBe(false);
        expect(s.analytics.groupIdentified).toEqual([
          {
            groupType: "organization",
            groupKey: CREATED.organization_id,
            properties: { organization_slug: CREATED.organization_slug },
          },
          {
            groupType: "project",
            groupKey: VALID_REF,
            properties: { organization_slug: CREATED.organization_slug },
          },
        ]);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("fails on a busy project lease without publishing supabase/.link.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" } });
      yield* fs.makeDirectory(path.join(s.workdir, "supabase"), { recursive: true });
      yield* holdLock(
        path.join(s.workdir, "supabase", ".supabase.lock.lease"),
        "1 hour",
        "supabase.lock",
      );

      // The lease wait runs on the test clock; the lock stays held, so the outcome is fixed.
      const error = yield* bootstrap(
        flags({ template: Option.some("scratch") }),
        FAST_BACKOFF,
      ).pipe(
        Effect.provide(s.layer),
        Effect.flip,
        Effect.raceFirst(
          TestClock.adjust("61 seconds").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
        ),
      );

      expect(error).toMatchObject({ _tag: "LockResolutionError", reason: "lease-busy" });
      expect(Option.isNone(yield* readProjectLink(s.workdir))).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "a downloaded template fails closed on an invalid SUPABASE_EXPERIMENTAL_STACK_ENABLED",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const s = setup(path, {
          env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "yes" },
          samples: [NEXTJS_TEMPLATE],
        });
        const error = yield* bootstrap(
          flags({ template: Option.some("nextjs") }),
          FAST_BACKOFF,
        ).pipe(Effect.provide(s.layer), Effect.flip);
        expect(error._tag).toBe("ExperimentalFeatureFlagError");
        expect(s.createBodies).toEqual([]);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "scratch scaffolding fails closed on an invalid SUPABASE_EXPERIMENTAL_STACK_ENABLED before writing config",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const s = setup(path, { env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "yes" } });
        const exit = yield* Effect.exit(
          bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
            Effect.provide(s.layer),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ExperimentalFeatureFlagError");
          expect(Cause.pretty(exit.cause)).toContain(
            'Invalid SUPABASE_EXPERIMENTAL_STACK_ENABLED="yes" (sets experimental.stack.enabled): expected true or false.',
          );
        }
        expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(false);
        expect(s.out.stderrText).not.toContain("Created a new project at");
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("downloads a named template matched by argument", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { samples: [NEXTJS_TEMPLATE] });
      yield* bootstrap(flags({ template: Option.some("NextJS") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.downloads).toHaveLength(1);
      expect(s.downloads[0]).toEqual({ url: NEXTJS_TEMPLATE.url, targetDir: s.workdir });
      expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(false);
      expect(s.out.stdoutText).toContain(`Downloading: ${NEXTJS_TEMPLATE.url}`);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("ignores SUPABASE_EXPERIMENTAL_STACK_ENABLED on a downloaded template", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, {
        samples: [NEXTJS_TEMPLATE],
        env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" },
      });
      yield* bootstrap(flags({ template: Option.some("NextJS") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.downloads).toHaveLength(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("rejects an unknown template argument", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { samples: [NEXTJS_TEMPLATE] });
      const exit = yield* Effect.exit(
        bootstrap(flags({ template: Option.some("nope") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("BootstrapInvalidTemplateError");
        expect(causeText).toContain("Invalid template: nope");
      }
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("prompts for a template when none is given", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { samples: [NEXTJS_TEMPLATE] });
      // Default mock promptSelect picks the first option (the nextjs template).
      yield* bootstrap(flags(), FAST_BACKOFF).pipe(Effect.provide(s.layer));
      expect(s.out.promptSelectCalls[0]?.message).toBe(
        "Which starter template do you want to use?",
      );
      expect(s.downloads).toHaveLength(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("asks for hosted-mutation consent once for the whole bootstrap", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { promptConfirmResponses: [true] });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.promptConfirmCalls).toHaveLength(1);
      expect(s.createBodies).toHaveLength(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("prompts for a workdir prefilled with the current directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, {
        workdir: Option.none(),
        promptTextResponses: [tempRoot.current],
      });
      // No `--workdir` flag and no captured `SUPABASE_WORKDIR`, so the handler must prompt.
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.promptTextCalls).toEqual([
        {
          message: "Enter a directory to bootstrap your project: ",
          opts: { initialValue: path.join(path.dirname(s.workdir), path.sep) },
        },
      ]);
      expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("bootstraps into the current directory when the prefilled path is accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const prefill = path.join(tempRoot.current, path.sep);
      const s = setup(path, {
        workdir: Option.none(),
        cwd: tempRoot.current,
        promptTextResponses: [prefill],
      });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.promptTextCalls).toEqual([
        {
          message: "Enter a directory to bootstrap your project: ",
          opts: { initialValue: prefill },
        },
      ]);
      expect(yield* fs.exists(path.join(tempRoot.current, "supabase", "config.jsonc"))).toBe(true);
      expect(s.out.stderrText).not.toContain("Using workdir");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("uses the SUPABASE_WORKDIR env value without prompting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // No `--workdir` flag; the settings carry the captured `SUPABASE_WORKDIR`, which the
      // handler uses verbatim instead of prompting.
      const s = setup(path, { workdir: Option.none(), workdirEnvValue: tempRoot.current });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.promptTextCalls).toEqual([]);
      expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("aborts when the user declines to overwrite a non-empty workdir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { promptConfirmResponses: [true, false] });
      yield* fs.writeFileString(path.join(tempRoot.current, "existing.txt"), "keep me");
      const exit = yield* Effect.exit(
        bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("BootstrapOverwriteDeclinedError");
      }
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("proceeds past a non-empty workdir with --yes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { yes: true });
      yield* fs.writeFileString(path.join(tempRoot.current, "existing.txt"), "keep me");
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.stderrText).toContain("Do you want to overwrite existing files in ");
      expect(s.out.stderrText).toContain(" directory? [Y/n] y\n");
      expect(yield* fs.exists(path.join(s.workdir, "supabase", "config.jsonc"))).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("runs the browser login flow when no token is present (one cli_login_completed)", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { loggedIn: false });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.credentials.savedToken).toBeDefined();
      expect(s.loginApi.loginCallCount).toBe(1);
      expect(s.loginApi.gotrueCallCount).toBe(1);
      expect(s.out.stdoutText).toContain(
        "Hello from Supabase! Press Enter to open browser and login automatically.\n" +
          "Here is your login link in case browser did not open https://supabase.com/dashboard/cli/login?session_id=test-session-id&token_name=cli_test%40host_123&public_key=04abcd\n\n" +
          "Token cli_test@host_123 created successfully.\n\nYou are now logged in. Happy coding!\n",
      );
      expect(
        s.analytics.captured.map((c) => c.event).filter((e) => e === "cli_login_completed"),
      ).toHaveLength(1);
      expect(s.telemetry.flushCount).toBe(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("skips login when already authenticated (no login event, no project-linked event)", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { loggedIn: true });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      const events = s.analytics.captured.map((c) => c.event);
      expect(events).not.toContain("cli_login_completed");
      expect(events).not.toContain("cli_project_linked");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("retries fetching api keys until they are available", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { apiKeysFailTimes: 2 });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.apiKeysCalls).toBe(3);
      const linkingLines = s.out.stderrText.match(/Linking project\.\.\./g) ?? [];
      expect(linkingLines.length).toBeGreaterThanOrEqual(3);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("retries the native push connection until it succeeds", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { pushConnectFailTimes: 2, debug: true });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.pushConnectCalls).toHaveLength(3);
      // The stderr retry notice needs 3+ failures to fire; asserting via the debug logger
      // (`debug: true` above) catches both attempts with only 2 failures here.
      const retryLines = s.out.stderrText.match(/connection refused\nRetry \(\d\/8\): /g) ?? [];
      expect(retryLines.length).toBe(2);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live.each([
    { name: "DNS lookup failure", cause: { code: "ENOTFOUND" } },
    { name: "connection reset during the handshake", cause: { code: "ECONNRESET" } },
    {
      name: "database still starting up",
      cause: { message: "the database system is starting up", code: "57P03", severity: "FATAL" },
    },
    { name: "temporary DNS failure", cause: { code: "EAI_AGAIN" } },
    {
      name: "missing tenant or user",
      cause: { message: "Tenant or user not found", code: "XX000", severity: "FATAL" },
    },
  ])("retries a transient push connection failure: $name", ({ cause }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, {
        pushConnectFailTimes: 1,
        pushConnectFailure: cause,
        debug: true,
      });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.pushConnectCalls).toHaveLength(2);
      expect(s.out.stderrText).toContain("Retry (1/8):");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("retries a DNS-over-HTTPS transport failure", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const failingFetch = Object.assign(() => Promise.reject(new TypeError("network down")), {
        preconnect: () => Promise.resolve(),
      });
      const dohError = yield* resolveHostsOverHttps("db.example.com").pipe(
        Effect.provideService(FetchHttpClient.Fetch, failingFetch),
        Effect.flip,
      );
      const s = setup(path, {
        pushConnectFailTimes: 1,
        pushConnectFailure: dohError,
        debug: true,
      });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.pushConnectCalls).toHaveLength(2);
      expect(s.out.stderrText).toContain("Retry (1/8):");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("does not retry a non-retryable push connection failure", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, {
        pushConnectFailTimes: 1,
        pushConnectNonRetryable: true,
        debug: true,
      });
      const error = yield* bootstrap(
        flags({ template: Option.some("scratch") }),
        FAST_BACKOFF,
      ).pipe(Effect.provide(s.layer), Effect.flip);
      expect(error).toBeInstanceOf(DbConnectError);
      expect(s.pushConnectCalls).toHaveLength(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("does not replay successful custom roles after a migration fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { failMigrationExec: true });
      const migrationsDir = path.join(s.workdir, "supabase", "migrations");
      yield* fs.makeDirectory(migrationsDir, { recursive: true });
      yield* fs.writeFileString(path.join(s.workdir, "supabase", "roles.sql"), "create role app;");
      yield* fs.writeFileString(
        path.join(migrationsDir, "20240101000000_test.sql"),
        "create table t ();",
      );
      const exit = yield* Effect.exit(
        bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("migration failed");
      }
      expect(s.rolesExecCount()).toBe(1);
      expect(s.migrationExecCount()).toBe(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("fails when a service stays unhealthy", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, {
        health: { status: 200, body: [{ name: "db", healthy: false, status: "UNHEALTHY" }] },
      });
      const exit = yield* Effect.exit(
        bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("Service not healthy: db (UNHEALTHY)");
      }
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("fails with an Error status when the health endpoint returns non-200", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { health: { status: 503, body: { message: "down" } } });
      const exit = yield* Effect.exit(
        bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("Error status 503");
      }
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("merges .env.example derived keys", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path);
      yield* fs.makeDirectory(tempRoot.current, { recursive: true });
      yield* fs.writeFileString(
        path.join(tempRoot.current, ".env.example"),
        "POSTGRES_USER=example\nNEXT_PUBLIC_SUPABASE_ANON_KEY=example\n",
      );
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      const env = yield* fs.readFileString(path.join(s.workdir, ".env"));
      expect(env).toContain('POSTGRES_USER="postgres"');
      expect(env).toContain('NEXT_PUBLIC_SUPABASE_ANON_KEY="anon-key"');
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("continues (non-fatal) when the .env.example is malformed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path);
      yield* fs.makeDirectory(tempRoot.current, { recursive: true });
      yield* fs.writeFileString(path.join(tempRoot.current, ".env.example"), "!=");
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.out.stderrText).toContain("Failed to create .env file:");
      // Bootstrap still completes through the native db push step.
      expect(s.pushConnectCalls).toHaveLength(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live(
    "pushes natively — falls back to the IPv4 pooler when the direct host is unreachable, no subprocess",
    () =>
      // The test's direct db host is never reachable, so `resolveLinkedConn` falls back to the
      // IPv4 pooler fed by `setup()`'s pooler-config mock via the saved pooler-url file.
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const s = setup(path);
        yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        );
        expect(s.pushConnectCalls).toHaveLength(1);
        expect(s.pushConnectCalls[0]?.host).toBe("aws-0-us-east-1.pooler.supabase.com");
        expect(s.pushConnectCalls[0]?.user).toBe(`postgres.${VALID_REF}`);
        expect(s.out.stdoutText).toContain("Remote database is up to date.");
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live(
    "falls back to the direct-host config and keeps retrying push when connection resolution itself fails",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const s = setup(path, { poolerAvailable: false, pushConnectFailTimes: 1 });
        yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
          Effect.provide(s.layer),
        );
        expect(s.out.stderrText).toContain("IPv6 is not supported on your current network");
        expect(s.pushConnectCalls).toHaveLength(2);
        expect(s.pushConnectCalls[0]?.host).toBe(`db.${VALID_REF}.supabase.co`);
        expect(s.pushConnectCalls[0]?.port).toBe(5432);
        expect(s.pushConnectCalls[0]?.user).toBe("postgres");
        expect(s.pushConnectCalls[0]?.database).toBe("postgres");
        expect(s.pushConnectCalls[0]?.password).toBe("s3cret");
        expect(s.pushConnectCalls[0]).toMatchObject({
          sslmode: "require",
          sslrootcertInline: rootCaBundle(),
        });
        expect(s.out.stdoutText).toContain("Remote database is up to date.");
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("pushes with the flag-sourced password (used as the create password too)", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { password: "pw123" });
      yield* bootstrap(
        flags({ template: Option.some("scratch"), password: Option.some("pw123") }),
        FAST_BACKOFF,
      ).pipe(Effect.provide(s.layer));
      expect(s.pushConnectCalls[0]?.password).toBe("pw123");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("pushes with the prompted password when --password is empty", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // An explicit `--password ""` (e.g. unset `$SUPABASE_DB_PASSWORD` expanded by the shell)
      // leaves the password empty, so the create step prompts, and the push reuses that same
      // resolved connection.
      const s = setup(path, { promptPasswordResponses: ["prompted-pw"], password: "" });
      yield* withEnvVar(
        "SUPABASE_DB_PASSWORD",
        undefined,
        bootstrap(
          flags({ template: Option.some("scratch"), password: Option.some("") }),
          FAST_BACKOFF,
        ).pipe(Effect.provide(s.layer)),
      );
      expect(s.pushConnectCalls[0]?.password).toBe("prompted-pw");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("pushes with the SUPABASE_DB_PASSWORD password when no flag is given", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { password: null, env: { SUPABASE_DB_PASSWORD: "env-pw" } });
      yield* bootstrap(
        flags({ template: Option.some("scratch"), password: Option.none() }),
        FAST_BACKOFF,
      ).pipe(Effect.provide(s.layer));
      expect(s.pushConnectCalls[0]?.password).toBe("env-pw");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("seeds the project create request with the SUPABASE_DB_PASSWORD password", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { password: null, env: { SUPABASE_DB_PASSWORD: "settings-pw" } });
      yield* bootstrap(
        flags({ template: Option.some("scratch"), password: Option.none() }),
        FAST_BACKOFF,
      ).pipe(Effect.provide(s.layer));
      expect(s.createBodies).toHaveLength(1);
      expect(s.createBodies[0]).toMatchObject({ db_pass: "settings-pw" });
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("flushes telemetry and caches the linked project via ensuring", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path);
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      expect(s.telemetry.flushed).toBe(true);
      expect(s.linkedCache.cached).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("emits a single structured result in json mode", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const s = setup(path, { format: "json", yes: true });
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      const successes = s.out.messages.filter((m) => m.type === "success");
      expect(successes).toHaveLength(1);
      expect(successes[0]?.data).toMatchObject({
        project_ref: VALID_REF,
        template: "scratch",
        start_command: "supabase start",
        workdir: s.workdir,
      });
      expect(s.out.stdoutText).not.toContain("To start your app:");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("reports env_file: null in the json result when the .env write fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const s = setup(path, { format: "json", yes: true });
      yield* fs.makeDirectory(tempRoot.current, { recursive: true });
      yield* fs.writeFileString(path.join(tempRoot.current, ".env.example"), "!=");
      yield* bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(s.layer),
      );
      const success = s.out.messages.find((m) => m.type === "success");
      expect(success?.data).toMatchObject({ env_file: null });
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

describeHostedConsent("bootstrap", {
  api: { handler: bootstrapApiHandler({}).handler },
  invoke: ({ workdir, out }) => {
    const login = mockLoginApi({ gotrueId: "gotrue-user" });
    const substrate = Layer.mergeAll(
      Layer.succeed(TemplateService, {
        listSamples: Effect.succeed([]),
        download: () => Effect.void,
      }),
      fakeDbConnection({}).dbConnectionLayer,
      login.layer,
      mockLoginCrypto().layer,
      mockBrowser,
      Layer.succeed(WorkdirFlag, Option.some(workdir)),
      Layer.succeed(DnsResolverFlag, "native"),
      Layer.succeed(NetworkIdFlag, Option.none()),
      Layer.succeed(DebugFlag, false),
      debugLoggerLayer.pipe(Layer.provide(Layer.succeed(DebugFlag, false))),
      configValuesLayer({
        output: out.layer,
        flags: [flagInput("linkedDb.password", "password", "s3cret")],
      }),
    );
    return {
      run: bootstrap(flags({ template: Option.some("scratch") }), FAST_BACKOFF).pipe(
        Effect.provide(substrate),
      ),
    };
  },
});
