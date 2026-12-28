import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { vi } from "vitest";

vi.mock("node:net", (importOriginal) =>
  Promise.all([
    import("../../../../tests/helpers/refuse-invalid-db-hosts.ts"),
    importOriginal<typeof import("node:net")>(),
  ]).then(([helper, net]) => helper.refuseInvalidDbHosts(net)),
);

import { stripAnsi } from "../../../../tests/helpers/ansi.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  jsonResponse,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
  useTempWorkdir,
  sequentialExecBatch,
} from "../../../../tests/helpers/command-mocks.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { describeDbTargetSelection } from "../../../../tests/helpers/db-target-selection.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  asRecordedRequests,
  provideEnv,
  realDbConfigResolver,
  realLinkedProjectCache,
  recordingProjectHttpClient,
  serveLinkedDatabase,
  stubManagementApi,
  type StubbedRequest,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { DnsResolverFlag, OutputFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import type { OutputFormat } from "../../../shared/output/types.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import type {
  DbConnectionInput,
  ResolvedDbConnection,
} from "../../../command-internal/db-config.types.ts";
import { DbExecError } from "../../../command-internal/db-connection.errors.ts";
import { type DbSession, DbConnection } from "../../../command-internal/db-connection.service.ts";
import { MigrationApplyError } from "../../../command-internal/migration-apply.ts";
import { MigrationVaultError } from "../../../command-internal/vault.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { MigrationMissingLocalError, MigrationMissingRemoteError } from "./up.errors.ts";
import { testMigration } from "../migration.test-helper.ts";
import { migrationUpDeclaration } from "./up.command.ts";
import type { MigrationUpFlags } from "./up.command.ts";
import { branchRow } from "../../../../tests/helpers/remote-selection.ts";

const migrationUp = testMigration("up", migrationUpDeclaration);

const LIST_SQL = "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version";
const READ_VAULT = "SELECT id, name FROM vault.secrets WHERE name = ANY($1)";

interface SetupOpts {
  /** Runs the real `DbConfigResolver` and linked-project cache against `workdir`. */
  readonly realLayers?: boolean;
  readonly format?: OutputFormat;
  readonly yes?: boolean;
  readonly remote?: ReadonlyArray<string>;
  readonly failApply?: boolean;
  readonly failVault?: boolean;
  readonly existingVault?: ReadonlyArray<{ id: string; name: string }>;
  readonly args?: ReadonlyArray<string>;
}

function fakeDatabase(opts: SetupOpts = {}) {
  const execs: Array<string> = [];
  const queries: Array<{ sql: string; params?: ReadonlyArray<unknown> }> = [];

  const resolverCalls: Array<DbConnectionInput> = [];
  const resolver = Layer.succeed(DbConfigResolver, {
    resolveConnection: (input: DbConnectionInput) => {
      resolverCalls.push(input);
      return Effect.succeed({
        conn: {
          host: "127.0.0.1",
          port: 54322,
          user: "postgres",
          password: "x",
          database: "postgres",
        },
        isLocal: input.target.kind === "local",
        ref: input.target.kind === "linked" ? Option.some(input.target.ref) : Option.none(),
        target: input.target,
      } satisfies ResolvedDbConnection);
    },
    resolvePoolerFallback: () => Effect.succeedNone,
  });

  const connection = Layer.succeed(DbConnection, {
    connect: () => {
      const session: DbSession = {
        exec: (sql: string) =>
          Effect.suspend(() => {
            execs.push(sql);
            return opts.failApply === true && sql.startsWith("create table boom")
              ? Effect.fail(new DbExecError({ message: "syntax error" }))
              : Effect.void;
          }),
        query: (sql: string, params?: ReadonlyArray<unknown>) =>
          Effect.suspend(() => {
            queries.push({ sql, params });
            if (opts.failVault === true && sql === READ_VAULT)
              return Effect.fail(new DbExecError({ message: "boom" }));
            if (sql === LIST_SQL)
              return Effect.succeed((opts.remote ?? []).map((version) => ({ version })));
            if (sql === READ_VAULT)
              return Effect.succeed<ReadonlyArray<Record<string, unknown>>>([
                ...(opts.existingVault ?? []),
              ]);
            return Effect.succeed<ReadonlyArray<Record<string, unknown>>>([]);
          }),
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
        // Replays each statement through exec/query so recordings and failure injection apply.
        execBatch: (statements) => sequentialExecBatch(session)(statements),
      };
      return Effect.succeed(session);
    },
  });
  return { resolver, connection, execs, queries, resolverCalls };
}

function setup(workdir: string, opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();
  const { resolver, connection, execs, queries, resolverCalls } = fakeDatabase(opts);

  // The flag value takes precedence over the VALID_REF fallback, so tests can assert the
  // flag drives the linked ref.
  const projectRef = Layer.succeed(ProjectRefResolver, {
    resolve: () => Effect.succeed(VALID_REF),
    resolveForLink: () => Effect.succeed(VALID_REF),
    resolveRef: (flagValue: Option.Option<string>) =>
      Effect.succeed({
        ref: Option.getOrElse(flagValue, () => VALID_REF),
        source: Option.isSome(flagValue) ? "flag" : "file",
        matchesLinkedRef: Option.isNone(flagValue),
      }),
    resolveOptional: () => Effect.succeedSome(VALID_REF),
    promptProjectRef: () => Effect.succeed(VALID_REF),
  });

  const http = recordingProjectHttpClient(VALID_REF);
  const branchApi = mockCommandPlatformApi({
    handler: (request) => Effect.succeed(jsonResponse(request, 200, [branchRow("feature-x")])),
  });
  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "no" }),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(OutputFlag, Option.none()),
    mockTty(),
    out.layer,
    telemetry.layer,
    opts.realLayers === true
      ? realLinkedProjectCache({
          httpClient: http.layer,
          cliSettings: mockCommandSettings({ workdir }),
        })
      : cache.layer,
    opts.realLayers === true
      ? realDbConfigResolver({
          workdir,
          dbConnection: connection,
          env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        })
      : resolver,
    connection,
    projectRef,
    mockCommandSettings({ workdir }),
    Layer.succeed(DnsResolverFlag, "native"),
    Layer.succeed(CliArgs, { args: opts.args ?? [] }),
    commandRuntimeLayer(["migration", "up"]).pipe(
      Layer.provide([Platform.layer, Platform.cryptoLayer]),
    ),
    branchApi.layer,
    Platform.layer,
    Platform.cryptoLayer,
  );
  return {
    layer,
    http,
    out,
    telemetry,
    execs,
    queries,
    cache,
    resolverCalls,
    branchRequests: branchApi.requests,
  };
}

const flags = (over: Partial<MigrationUpFlags> = {}): MigrationUpFlags => ({
  includeAll: over.includeAll ?? false,
  skipChecks: over.skipChecks ?? false,
  dbUrl: over.dbUrl ?? Option.none(),
  remote: over.remote ?? Option.none(),
  linked: over.linked ?? false,
  local: over.local ?? false,
  projectRef: over.projectRef ?? Option.none(),
});

const seed = Effect.fnUntraced(function* (
  workdir: string,
  name: string,
  body = "create table a;\n",
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = `${workdir}/supabase/migrations`;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(`${dir}/${name}`, body);
});

const writeProjectFile = Effect.fnUntraced(function* (workdir: string, name: string, body: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(workdir, "supabase");
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, name), body);
});
const insertedVersions = (queries: Array<{ sql: string; params?: ReadonlyArray<unknown> }>) =>
  queries
    .filter((q) => q.sql.includes("INSERT INTO supabase_migrations"))
    .map((q) => q.params?.[0]);

const tmp = useTempWorkdir();

describe("migration up", () => {
  it.effect("applies pending migrations in order and prints progress", () => {
    const { layer, out, queries } = setup(tmp.current, { remote: ["20240101000000"] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* seed(tmp.current, "20240102000000_b.sql");
      yield* seed(tmp.current, "20240103000000_c.sql");
      yield* migrationUp(flags());
      const stderr = stripAnsi(out.stderrText);
      const stdout = stripAnsi(out.stdoutText);
      expect(stderr).toContain("Applying migration 20240102000000_b.sql...");
      expect(stderr).toContain("Applying migration 20240103000000_c.sql...");
      expect(stdout).not.toContain("Applying migration");
      expect(stdout).not.toContain("up to date");
      expect(stderr).not.toContain("up to date");
      expect(insertedVersions(queries)).toEqual(["20240102000000", "20240103000000"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("errors with a revert suggestion when a remote version is missing locally", () => {
    const { layer } = setup(tmp.current, { remote: ["20240101000000", "20240199000000"] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      const error = yield* migrationUp(flags()).pipe(Effect.flip);
      expect(error).toBeInstanceOf(MigrationMissingLocalError);
      expect(error).toMatchObject({
        suggestion: expect.stringContaining("migration repair --status reverted 20240199000000\n"),
      });
      expect(error).toMatchObject({
        suggestion: expect.stringContaining("supabase db pull\n"),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("errors with an --include-all suggestion on an out-of-order local migration", () => {
    const { layer } = setup(tmp.current, { remote: ["20240102000000"] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* seed(tmp.current, "20240102000000_b.sql");
      const error = yield* migrationUp(flags()).pipe(Effect.flip);
      expect(error).toBeInstanceOf(MigrationMissingRemoteError);
    }).pipe(Effect.provide(layer));
  });

  it.effect.skipIf(process.platform === "win32")(
    "handles backslashes in POSIX migration filenames",
    () => {
      const { layer, queries } = setup(tmp.current, { remote: ["20240102000000"] });
      return Effect.gen(function* () {
        yield* seed(tmp.current, "20240101000000_a.sql");
        yield* seed(tmp.current, "20240102000000_b.sql");
        yield* seed(tmp.current, "20240103000000_folder\\name.sql");
        yield* migrationUp(flags({ includeAll: true }));
        expect(insertedVersions(queries)).toEqual(["20240101000000", "20240103000000"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("applies out-of-order migrations with --include-all in the right order", () => {
    const { layer, queries } = setup(tmp.current, { remote: ["20240102000000"] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql"); // out-of-order (before applied 02)
      yield* seed(tmp.current, "20240102000000_b.sql"); // already applied on remote
      yield* seed(tmp.current, "20240103000000_c.sql"); // trailing pending
      yield* migrationUp(flags({ includeAll: true }));
      expect(insertedVersions(queries)).toEqual(["20240101000000", "20240103000000"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("creates a new [db.vault] secret before applying migrations", () => {
    const { layer, out, queries } = setup(tmp.current, {
      remote: [],
    });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* writeProjectFile(tmp.current, "config.toml", '[db.vault]\nmy_secret = "shhh"\n');
      yield* migrationUp(flags());
      expect(stripAnsi(out.stderrText)).toContain("Updating vault secrets...");
      const create = queries.find((q) => q.sql.includes("create_secret"));
      expect(create?.params).toEqual(["shhh", "my_secret"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports a vault upsert failure", () => {
    const { layer } = setup(tmp.current, {
      remote: [],
      failVault: true,
    });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* writeProjectFile(tmp.current, "config.toml", '[db.vault]\nmy_secret = "shhh"\n');
      const error = yield* migrationUp(flags()).pipe(Effect.flip);
      expect(error).toBeInstanceOf(MigrationVaultError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("updates an existing [db.vault] secret by id", () => {
    const { layer, queries } = setup(tmp.current, {
      remote: [],
      existingVault: [{ id: "vault-id-1", name: "my_secret" }],
    });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* writeProjectFile(tmp.current, "config.toml", '[db.vault]\nmy_secret = "shhh"\n');
      yield* migrationUp(flags());
      const update = queries.find((q) => q.sql.includes("update_secret"));
      expect(update?.params).toEqual(["vault-id-1", "shhh"]);
      expect(queries.some((q) => q.sql.includes("create_secret"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "applies nothing and asks for no consent on a linked project that is up to date",
    () => {
      const { layer, out, queries } = setup(tmp.current, {
        format: "json",
        remote: ["20240101000000"],
      });
      return Effect.gen(function* () {
        yield* seed(tmp.current, "20240101000000_a.sql");
        yield* migrationUp(flags({ remote: Option.some({ _tag: "Linked" }) }));
        expect(insertedVersions(queries)).toEqual([]);
        expect(JSON.parse(out.stdoutText)).toMatchObject({ message: "Migrations applied" });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reports a remote database as up to date for a linked target", () => {
    const { layer, out } = setup(tmp.current, { remote: ["20240101000000"] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* migrationUp(flags({ remote: Option.some({ _tag: "Linked" }) }));
      expect(stripAnsi(out.stdoutText)).toContain("Remote database is up to date.");
      expect(stripAnsi(out.stdoutText)).not.toContain("Local database is up to date.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured result in json", () => {
    const { layer, out } = setup(tmp.current, { format: "json", remote: [] });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* migrationUp(flags());
      expect(JSON.parse(out.stdoutText)).toMatchObject({ message: "Migrations applied" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("caches only the linked invocation when alternating database targets", () => {
    const { layer, cache, resolverCalls } = setup(tmp.current, {
      remote: ["20240101000000"],
    });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* migrationUp(flags({ local: true }));
      expect(cache.cacheCount).toBe(0);
      yield* migrationUp(flags({ remote: Option.some({ _tag: "Linked" }) }));
      expect(cache.cacheCount).toBe(1);
      expect(cache.cachedRef).toBe(VALID_REF);
      yield* migrationUp(flags({ local: true }));
      expect(cache.cacheCount).toBe(1);
      expect(resolverCalls.map(({ target }) => target.kind)).toEqual(["local", "linked", "local"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([false, true])("surfaces an apply failure (linked: %s)", (linked) => {
    const { layer, cache, out } = setup(tmp.current, {
      format: "json",
      remote: [],
      yes: true,
      failApply: true,
    });
    return Effect.gen(function* () {
      yield* seed(tmp.current, "20240101000000_a.sql", "create table boom;\n");
      const error = yield* migrationUp(flags({ linked })).pipe(Effect.flip);
      expect(error).toBeInstanceOf(MigrationApplyError);
      expect(out.failures).toHaveLength(1);
      expect(cache.cacheCount).toBe(linked ? 1 : 0);
      expect(cache.cachedRef).toBe(linked ? VALID_REF : undefined);
    }).pipe(Effect.provide(layer));
  });

  it.effect("mints a login role and fills the cache through the real resolver and cache", () => {
    const ctx = setup(tmp.current, { realLayers: true, remote: [], yes: true });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* migrationUp(flags({ remote: Option.some({ _tag: "Ref", ref: VALID_REF }) }));
      expect(insertedVersions(ctx.queries)).toEqual(["20240101000000"]);
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /v1/projects/${VALID_REF}/config/database/pooler`,
        `POST /v1/projects/${VALID_REF}/network-bans/retrieve`,
        `POST /v1/projects/${VALID_REF}/cli/login-role`,
      ]);
      expect(ctx.http.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({
        command: "migration up",
        activeFlags: { remote: VALID_REF },
        requests: [...asRecordedRequests(requests), ...ctx.http.calls],
        exact: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(ctx.layer),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });

  it.effect("defaults to the local target and makes no Management API request", () => {
    const ctx = setup(tmp.current, { realLayers: true, remote: [] });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      yield* seed(tmp.current, "20240101000000_a.sql");
      yield* migrationUp(flags());
      expect(insertedVersions(ctx.queries)).toEqual(["20240101000000"]);
      expect(requests).toEqual([]);
      expect(ctx.http.calls).toEqual([]);
      assertPermissionDrift({
        command: "migration up",
        requests: [],
        exact: true,
      });
      expect(() =>
        assertPermissionDrift({
          command: "migration up",
          requests: [
            {
              method: "POST",
              url: `https://api.supabase.com/v1/projects/${VALID_REF}/cli/login-role`,
            },
          ],
        }),
      ).toThrow(/condition doesn't hold/);
    }).pipe(
      Effect.scoped,
      Effect.provide(ctx.layer),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });
});

describeDbTargetSelection("migration up", {
  dbUrl: true,
  workdir: () => tmp.current,
  attempt: ({ workdir, args, target }) => {
    const ctx = setup(workdir, { yes: true, remote: [], args });
    return {
      layer: ctx.layer,
      out: ctx.out,
      run: migrationUp(flags(target)),
      target: () => ctx.resolverCalls[0]?.target,
      cachedRef: () => ctx.cache.cachedRef,
      branchLookups: () => ctx.branchRequests,
      apiRequests: () => ctx.branchRequests,
    };
  },
});

describeHostedConsent("migration up", {
  setup: (workdir) => seed(workdir, "20240101000000_a.sql"),
  invoke: () => {
    const db = fakeDatabase({ remote: [] });
    return {
      run: migrationUp(flags({ remote: Option.some({ _tag: "Linked" }) })).pipe(
        Effect.provide(
          Layer.mergeAll(
            db.resolver,
            db.connection,
            cliConfigValuesTestLayer,
            mockTelemetryStateTracked().layer,
            Layer.succeed(DnsResolverFlag, "native"),
          ),
        ),
      ),
      mutations: () => insertedVersions(db.queries).length,
    };
  },
});
