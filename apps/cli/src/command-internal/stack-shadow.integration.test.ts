import {
  StackError,
  type DatabaseSnapshotOptions,
  type ServiceCreationInput,
  type ServiceInstances,
  type Stack,
} from "@supabase/stack/effect";
import { CliConfigSchema } from "@supabase/config";
import { BunCrypto, BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
} from "effect";
import { mockOutput } from "../../tests/helpers/mocks.ts";
import { mockCommandSettings } from "../../tests/helpers/command-mocks.ts";
import { cliConfigValuesTestLayer } from "../../tests/helpers/config-values-layer.ts";
import { runtimeInfoLayer } from "../shared/runtime/runtime-info.layer.ts";
import { DbConnection } from "./db-connection.service.ts";
import { dbConnectionLayer } from "./db-connection.sql-pg.layer.ts";
import { loadLocalProjectContext } from "./local-project-context.ts";
import { StackApi, stackApiLayer } from "./stack-api.ts";
import { StackCatalogSetup, stackCatalogSetupLayer } from "./stack-catalog-setup.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import {
  StackDerivedPublishMillis,
  stackAcquireShadowDatabase,
  stackMigrateShadow,
  stackShadowRuntime,
  stackWithShadowDatabase,
} from "./stack-shadow.ts";
import type { ShadowSetupInput } from "./db-bootstrap/shadow-database.ts";
import type { ArtifactPin } from "@supabase/stack/internal/artifacts";
import {
  database15,
  orioledb,
  orioledbConfigVersion,
  selection,
} from "../../tests/helpers/pins.ts";
import { seedLock, unbundled } from "../../tests/helpers/stack-lock.ts";

const defaultConfig = Schema.decodeSync(CliConfigSchema)({});

const recordingApi = (
  roots: string[],
  handles: Stack[],
  restoreFailures = 0,
  warmReadyFailures = 0,
  startFailure?: string,
  derivedRestoreFailures = 0,
) =>
  Layer.effect(
    StackApi,
    Effect.gen(function* () {
      const api = yield* StackApi;
      const failures = yield* Ref.make(restoreFailures);
      const readyFailures = yield* Ref.make(warmReadyFailures);
      const derivedFailures = yield* Ref.make(derivedRestoreFailures);
      return StackApi.of({
        ...api,
        create: Effect.fn("ShadowTest.create")((options) =>
          Effect.sync(() => roots.push(options.projectRoot)).pipe(
            Effect.andThen(api.create(options)),
            Effect.map((stack) => {
              const createService = Effect.fn("ShadowTest.createService")(function* (
                creation: ServiceCreationInput,
              ) {
                const instance = yield* stack.services.create(creation);
                if (instance.service !== "database") return instance;
                const restored = yield* Ref.make(false);
                return {
                  ...instance,
                  start:
                    startFailure === undefined
                      ? instance.start
                      : Effect.fail(new StackError({ operation: "start", message: startFailure })),
                  ready: Effect.gen(function* () {
                    if (yield* Ref.get(restored)) {
                      const remaining = yield* Ref.getAndUpdate(readyFailures, (value) =>
                        Math.max(0, value - 1),
                      );
                      if (remaining > 0)
                        return yield* new StackError({
                          operation: "ready",
                          message: "injected ready failure",
                        });
                    }
                    yield* instance.ready;
                  }),
                  restoreSnapshot: (key: string, options?: DatabaseSnapshotOptions) =>
                    Effect.gen(function* () {
                      const remaining = yield* Ref.getAndUpdate(failures, (value) =>
                        Math.max(0, value - 1),
                      );
                      const derived =
                        options?.scope === "derived" &&
                        (yield* Ref.getAndUpdate(derivedFailures, (value) =>
                          Math.max(0, value - 1),
                        )) > 0;
                      if (remaining > 0 || derived)
                        return yield* new StackError({
                          operation: "restoreSnapshot",
                          message: "injected restore failure",
                        });
                      const restoredSnapshot = yield* instance.restoreSnapshot(key, options);
                      yield* Ref.set(restored, restoredSnapshot);
                      return restoredSnapshot;
                    }),
                };
              });
              function create<Input extends ServiceCreationInput>(
                creation: Input,
              ): Effect.Effect<ServiceInstances[Input["service"]], StackError>;
              function create(
                creation: ServiceCreationInput,
              ): Effect.Effect<ServiceInstances[ServiceCreationInput["service"]], StackError> {
                return createService(creation);
              }
              return { ...stack, services: { ...stack.services, create } };
            }),
            Effect.tap((stack) =>
              Effect.sync(() => {
                handles.push(stack);
              }),
            ),
          ),
        ),
      });
    }),
  ).pipe(Layer.provide(stackApiLayer), Layer.provide(BunServices.layer));
const input = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workdir: string,
  setupOverrides: Partial<ShadowSetupInput<never>["setup"]> = {},
): ShadowSetupInput<never> => ({
  db: { major_version: 17, settings: {} },
  experimental: defaultConfig.experimental,
  jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
  jwtExpiry: 3600,
  networkId: "n",
  image: "stack-ephemeral",
  configImage: "stack-ephemeral",
  shadowPort: 54320,
  password: "postgres",
  projectId: "proj",
  isBitbucketPipeline: false,
  workdir,
  extraHosts: [],
  fs,
  path,
  hostname: "127.0.0.1",
  healthTimeoutSeconds: 60,
  setup: {
    majorVersion: 17,
    config: defaultConfig,
    dbUrl: "postgresql://postgres:postgres@127.0.0.1:54320/postgres",
    jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
    jwks: Effect.succeed("{}"),
    apiUrl: "http://127.0.0.1:54321",
    authExternalUrl: undefined,
    siteUrl: "http://127.0.0.1:3000",
    anonKey: "anon",
    serviceRoleKey: "service",
    storageTargetMigration: "",
    realtimeEnabledForSetup: false,
    storageEnabledForSetup: false,
    authEnabledForSetup: false,
    serviceVersionOverrides: {},
    projectEnvValues: undefined,
    debug: false,
    webhooksEnabled: false,
    apiAutoExposeNewTables: Option.none(),
    vault: [],
    ...setupOverrides,
  },
});

const query = Effect.fn("ShadowTest.query")(function* (url: string, sql: string) {
  const connection = yield* parseConnectionString(url);
  if (connection === undefined) return yield* Effect.die("invalid shadow URL");
  const db = yield* DbConnection;
  const session = yield* db.connect(connection, { isLocal: true, dnsResolver: "native" });
  return yield* session.query(sql);
});

describe("stack shadow databases", () => {
  it.effect("takes the shadow runtime from --stack, never from SUPABASE_STACK", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-runtime-" }),
      );
      const api = yield* StackApi;
      const register = (name: string | undefined, runtime: "native" | "docker") =>
        api
          .create({
            projectRoot: root,
            ...(name === undefined ? {} : { name }),
            stateRoot: path.join(root, "stacks"),
            cacheRoot: path.join(root, "cache", "stack"),
            runtime,
          })
          .pipe(Effect.scoped);
      yield* register(undefined, "native");
      yield* register("feature", "docker");
      const runtime = (stack?: string) =>
        stackShadowRuntime.pipe(
          Effect.provide(mockCommandSettings({ workdir: root, supabaseHome: root, stack })),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({ SUPABASE_STACK: "feature" }),
          ),
        );

      expect(yield* runtime()).toBe("native");
      expect(yield* runtime("feature")).toBe("docker");
    }).pipe(
      Effect.provide(Layer.mergeAll(stackApiLayer, runtimeInfoLayer)),
      Effect.provide([BunServices.layer, BunCrypto.layer]),
    ),
  );

  it.live(
    "publishes and restores a baseline while keeping migrations and ownership isolated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-test-" });
        yield* fs.makeDirectory(path.join(root, "supabase", "migrations"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "supabase", "migrations", "20260919000000_shadow.sql"),
          "CREATE TABLE public.shadow_probe(value text); INSERT INTO public.shadow_probe VALUES ('migrated'); CREATE TRIGGER shadow_probe_hook AFTER INSERT ON public.shadow_probe FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request('http://127.0.0.1:9', 'POST', '{}', '{}', '1000');",
        );
        const output = mockOutput();
        const roots: string[] = [];
        const handles: Stack[] = [];
        const layers = Layer.mergeAll(
          recordingApi(roots, handles),
          stackCatalogSetupLayer,
          dbConnectionLayer,
          runtimeInfoLayer,
          mockCommandSettings({ workdir: root, supabaseHome: root }),
          output.layer,
        );
        yield* Effect.gen(function* () {
          const setup = input(fs, path, root);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const cold = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(cold.restoredFromSnapshot).toBe(false);
              expect(cold.snapshotKey).toMatch(/^[0-9a-f]{16}$/u);
              expect(
                yield* query(cold.url, "SELECT rolname FROM pg_roles WHERE rolname = 'anon'"),
              ).toEqual([{ rolname: "anon" }]);
              expect(
                yield* query(cold.url, "SELECT to_regclass('public.shadow_probe') AS table_name"),
              ).toEqual([{ table_name: null }]);
              yield* stackMigrateShadow(cold, setup);
              expect(yield* query(cold.url, "SELECT value FROM public.shadow_probe")).toEqual([
                { value: "migrated" },
              ]);
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const warm = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(warm.restoredFromSnapshot).toBe(true);
              expect(warm.snapshotKey).toMatch(/^[0-9a-f]{16}$/u);
              expect(warm.snapshotKey).toBeDefined();
              expect(
                yield* query(warm.url, "SELECT rolname FROM pg_roles WHERE rolname = 'anon'"),
              ).toEqual([{ rolname: "anon" }]);
              expect(
                yield* query(warm.url, "SELECT to_regclass('public.shadow_probe') AS table_name"),
              ).toEqual([{ table_name: null }]);
              yield* stackMigrateShadow(warm, setup);
              expect(yield* query(warm.url, "SELECT value FROM public.shadow_probe")).toEqual([
                { value: "migrated" },
              ]);
            }),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const concurrentSetup = { ...setup, password: "parallel-postgres" };
              const catalog = yield* StackCatalogSetup;
              const arrivals = yield* Ref.make(0);
              const gate = yield* Deferred.make<void>();
              const barrierCatalog = StackCatalogSetup.of({
                ...catalog,
                apply: (catalogInput) =>
                  Effect.gen(function* () {
                    const count = yield* Ref.updateAndGet(arrivals, (value) => value + 1);
                    if (count === 2) yield* Deferred.succeed(gate, undefined);
                    else yield* Deferred.await(gate);
                    yield* catalog.apply(catalogInput);
                  }),
              });
              const [first, second] = yield* Effect.all(
                [
                  stackAcquireShadowDatabase(concurrentSetup, { runtime: "native" }).pipe(
                    Effect.provideService(StackCatalogSetup, barrierCatalog),
                  ),
                  stackAcquireShadowDatabase(concurrentSetup, { runtime: "native" }).pipe(
                    Effect.provideService(StackCatalogSetup, barrierCatalog),
                  ),
                ],
                { concurrency: "unbounded" },
              );
              expect(first.stack.id).not.toBe(second.stack.id);
              expect(first.database.id).not.toBe(second.database.id);
              expect(first.port).not.toBe(second.port);
              for (const handle of [first, second]) {
                const status = yield* handle.database.status;
                const sql = status.endpoints.find((endpoint) => endpoint.name === "sql");
                if (sql === undefined) return yield* Effect.die("missing SQL endpoint");
                const credentials = yield* handle.database.credentials({ from: "host" });
                if (credentials.databaseUrl === undefined)
                  return yield* Effect.die("missing database credentials");
                const connection = yield* parseConnectionString(credentials.databaseUrl);
                if (connection === undefined) return yield* Effect.die("invalid database URL");
                expect(sql.port).toBe(handle.port);
                expect(connection.port).toBe(sql.port);
              }
              expect(first.restoredFromSnapshot).toBe(false);
              expect(second.restoredFromSnapshot).toBe(false);
              const publishedKeys = [first.snapshotKey, second.snapshotKey].filter(
                (key): key is string => key !== undefined,
              );
              expect(publishedKeys).toHaveLength(2);
              expect(publishedKeys[0]).toMatch(/^[0-9a-f]{16}$/u);
              expect(publishedKeys[1]).toBe(publishedKeys[0]);
            }),
          );

          const recoveredKey = yield* Effect.scoped(
            Effect.gen(function* () {
              const recovered = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(recovered.restoredFromSnapshot).toBe(true);
              expect(recovered.snapshotKey).toBeDefined();
              expect(
                yield* query(recovered.url, "SELECT rolname FROM pg_roles WHERE rolname = 'anon'"),
              ).toEqual([{ rolname: "anon" }]);
              expect(
                yield* query(
                  recovered.url,
                  "SELECT to_regclass('public.shadow_probe') AS table_name",
                ),
              ).toEqual([{ table_name: null }]);
              return recovered.snapshotKey;
            }),
          );
          if (recoveredKey === undefined) return yield* Effect.die("missing recovery key");

          yield* fs.writeFileString(
            path.join(root, "supabase", "roles.sql"),
            "CREATE ROLE cache_probe;\n",
          );
          const rolesKey = yield* Effect.scoped(
            Effect.gen(function* () {
              const rolesChanged = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(rolesChanged.restoredFromSnapshot).toBe(false);
              expect(rolesChanged.snapshotKey).toBeDefined();
              expect(rolesChanged.snapshotKey).not.toBe(recoveredKey);
              expect(
                yield* query(
                  rolesChanged.url,
                  "SELECT rolname FROM pg_roles WHERE rolname = 'cache_probe'",
                ),
              ).toEqual([{ rolname: "cache_probe" }]);
              return rolesChanged.snapshotKey;
            }),
          );
          if (rolesKey === undefined) return yield* Effect.die("missing roles key");
          for (const shadowRoot of roots) expect(yield* fs.exists(shadowRoot)).toBe(false);
          for (const handle of handles)
            expect(yield* Effect.flip(handle.services.list)).toBeInstanceOf(StackError);
          expect(output.stderrText).not.toContain("Failed to destroy");
          const api = yield* StackApi;
          expect(yield* api.discover({ stateRoot: path.join(root, "stacks") })).toEqual([]);
        }).pipe(Effect.provide(layers));
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    420_000,
  );

  it.live(
    "reuses a derived shadow for the longest recent migration prefix and replays only the tail",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-derived-" });
        const migrationsDir = path.join(root, "supabase", "migrations");
        yield* fs.makeDirectory(migrationsDir, { recursive: true });
        const write = (name: string, sql: string) =>
          fs.writeFileString(path.join(migrationsDir, `${name}.sql`), sql);
        const table = (name: string) => `CREATE TABLE public.${name}_probe(value text);`;
        yield* write("20260901000000_first", table("first"));
        yield* write("20260902000000_second", table("second"));
        const output = mockOutput();
        const layers = Layer.mergeAll(
          recordingApi([], []),
          stackCatalogSetupLayer,
          dbConnectionLayer,
          runtimeInfoLayer,
          mockCommandSettings({ workdir: root, supabaseHome: root }),
          output.layer,
          Layer.succeed(StackDerivedPublishMillis, 0),
        );
        const applied = () => output.stderrText.split("Applying migration").length - 1;
        const tables = (url: string) =>
          query(
            url,
            "SELECT string_agg(tablename, ',' ORDER BY tablename) AS names FROM pg_tables WHERE schemaname = 'public'",
          );
        const derivedEntries = fs.readDirectory(
          path.join(root, "cache", "stack", "stack-database-snapshots-derived", "entries"),
        );
        const setup = input(fs, path, root);
        const opts = { runtime: "native" as const, migrations: true };
        const sync = (before: Effect.Effect<void> = Effect.void, shadowInput = setup) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* stackAcquireShadowDatabase(shadowInput, opts);
              yield* before;
              yield* stackMigrateShadow(handle, shadowInput);
              return { handle, tables: yield* tables(handle.url) };
            }),
          );
        yield* Effect.gen(function* () {
          const cold = yield* sync();
          expect(cold.handle.migratedPrefix).toBe(0);
          expect(applied()).toBe(2);

          const unchanged = yield* sync();
          expect(unchanged.handle.migratedPrefix).toBe(2);
          expect(unchanged.handle.snapshotKey).toBe(cold.handle.snapshotKey);
          expect(unchanged.tables).toEqual([{ names: "first_probe,second_probe" }]);
          expect(applied()).toBe(2);

          yield* write("20260903000000_third", table("third"));
          const tail = yield* sync();
          expect(tail.handle.migratedPrefix).toBe(2);
          expect(tail.tables).toEqual([{ names: "first_probe,second_probe,third_probe" }]);
          expect(applied()).toBe(3);

          yield* write("20260904000000_fourth", table("fourth"));
          yield* write("20260905000000_fifth", table("fifth"));
          const twoBack = yield* sync();
          expect(twoBack.handle.migratedPrefix).toBe(3);
          expect(applied()).toBe(5);
          expect(yield* derivedEntries).toHaveLength(1);

          /* The replay reads an edit that is reverted before the post-replay rehash. */
          const sixth = path.join(migrationsDir, "20260906000000_sixth.sql");
          yield* write("20260906000000_sixth", table("sixth"));
          const racing: FileSystem.FileSystem = {
            ...fs,
            readFileString: (file, encoding) =>
              file === sixth
                ? fs.writeFileString(sixth, table("edited")).pipe(
                    Effect.andThen(fs.readFileString(file, encoding)),
                    Effect.tap(() => fs.writeFileString(sixth, table("sixth"))),
                  )
                : fs.readFileString(file, encoding),
          };
          const raced = yield* sync(Effect.void, { ...setup, fs: racing });
          expect(raced.handle.migratedPrefix).toBe(5);
          expect(raced.tables).toEqual([
            { names: "edited_probe,fifth_probe,first_probe,fourth_probe,second_probe,third_probe" },
          ]);
          const guarded = yield* sync();
          expect(guarded.handle.migratedPrefix).toBe(5);
          expect(guarded.tables).toEqual([
            { names: "fifth_probe,first_probe,fourth_probe,second_probe,sixth_probe,third_probe" },
          ]);
          expect(applied()).toBe(7);

          /* A file added after acquire is replayed; a changed restored file is refused. */
          const added = yield* sync(
            write("20260907000000_seventh", table("seventh")).pipe(Effect.orDie),
          );
          expect(added.handle.migratedPrefix).toBe(6);
          expect(added.tables[0]?.names).toContain("seventh_probe");
          expect(applied()).toBe(8);
          const changed = yield* sync(
            write("20260902000000_second", table("renamed")).pipe(Effect.orDie),
          ).pipe(Effect.flip);
          expect(changed.message).toContain("Local migrations changed");
          yield* write("20260902000000_second", table("second"));

          const bypassed = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* stackAcquireShadowDatabase(setup, {
                ...opts,
                bypassCache: true,
              });
              yield* stackMigrateShadow(handle, setup);
              return handle;
            }),
          );
          expect(bypassed.migrations).toBeUndefined();
          expect(bypassed.migratedPrefix).toBe(0);
          expect(applied()).toBe(15);
        }).pipe(Effect.provide(layers));
        expect(output.stderrText).not.toContain("not cached");
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    600_000,
  );

  it.live(
    "publishes a derived shadow only from a slow replay that leaves a fresh session's state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-session-" });
        const output = mockOutput();
        const derivedEntries = fs.readDirectory(
          path.join(root, "cache", "stack", "stack-database-snapshots-derived", "entries"),
        );
        /* Each project replays one file on the shared baseline, then reports the derived count. */
        const sync = (name: string, sql: string, threshold = 0) =>
          Effect.gen(function* () {
            const workdir = path.join(root, name);
            const migrations = path.join(workdir, "supabase", "migrations");
            yield* fs.makeDirectory(migrations, { recursive: true });
            yield* fs.writeFileString(path.join(migrations, "20260901000000_session.sql"), sql);
            const setup = input(fs, path, workdir);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const acquired = yield* stackAcquireShadowDatabase(setup, {
                  runtime: "native",
                  migrations: true,
                });
                yield* stackMigrateShadow(acquired, setup);
              }),
            ).pipe(
              Effect.provideService(StackDerivedPublishMillis, threshold),
              Effect.provide(
                Layer.mergeAll(
                  recordingApi([], []),
                  stackCatalogSetupLayer,
                  dbConnectionLayer,
                  runtimeInfoLayer,
                  mockCommandSettings({ workdir, supabaseHome: root }),
                  output.layer,
                ),
              ),
            );
            return (yield* derivedEntries).length;
          });
        const table = (name: string) => `CREATE TABLE public.${name}_probe(value text);`;
        expect(yield* sync("fast", table("fast"), 3_600_000)).toBe(0);
        expect(
          yield* sync(
            "temp",
            "SELECT 1 AS value INTO TEMP scratch; CREATE TABLE public.temp_probe AS SELECT * FROM scratch;",
          ),
        ).toBe(0);
        expect(
          yield* sync(
            "role",
            "CREATE SCHEMA app; ALTER ROLE postgres SET search_path = app, public;",
          ),
        ).toBe(0);
        expect(
          yield* sync("type", `CREATE TYPE pg_temp.phase AS ENUM ('draft'); ${table("type")}`),
        ).toBe(0);
        expect(yield* sync("open", `BEGIN; ${table("open")}`)).toBe(0);
        expect(
          yield* sync(
            "dropped",
            `CREATE TEMP TABLE scratch(value text) ON COMMIT DROP; ${table("dropped")}`,
          ),
        ).toBe(1);
        expect(
          yield* sync(
            "other",
            `ALTER ROLE authenticated SET statement_timeout = '15s'; ${table("other")}`,
          ),
        ).toBe(2);
        expect(output.stderrText.split("Applying migration").length - 1).toBe(7);
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    300_000,
  );

  it.live(
    "falls back to the baseline after a failed derived restore",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "stack-shadow-derived-fallback-",
        });
        const migrationsDir = path.join(root, "supabase", "migrations");
        yield* fs.makeDirectory(migrationsDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(migrationsDir, "20260901000000_probe.sql"),
          "CREATE TABLE public.fallback_probe(value text);",
        );
        const output = mockOutput();
        const setup = input(fs, path, root);
        const run = (derivedRestoreFailures: number) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* stackAcquireShadowDatabase(setup, {
                runtime: "native",
                migrations: true,
              });
              yield* stackMigrateShadow(handle, setup);
              expect(
                yield* query(handle.url, "SELECT to_regclass('public.fallback_probe')::text AS t"),
              ).toEqual([{ t: "fallback_probe" }]);
              return handle;
            }),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                recordingApi([], [], 0, 0, undefined, derivedRestoreFailures),
                stackCatalogSetupLayer,
                dbConnectionLayer,
                runtimeInfoLayer,
                mockCommandSettings({ workdir: root, supabaseHome: root }),
                output.layer,
                Layer.succeed(StackDerivedPublishMillis, 0),
              ),
            ),
          );
        yield* run(0);
        const fallback = yield* run(1);
        expect(output.stderrText).toContain("migrated stack shadow unusable");
        expect(output.stderrText).not.toContain("baseline unusable");
        expect(fallback.restoredFromSnapshot).toBe(true);
        expect(fallback.migratedPrefix).toBe(0);
        expect((yield* run(0)).migratedPrefix).toBe(1);
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    300_000,
  );

  it.live(
    "bypasses and disables the cache without publication or restoration",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-cache-gate-" });
        const output = mockOutput();
        const roots: string[] = [];
        const handles: Stack[] = [];
        const layers = Layer.mergeAll(
          recordingApi(roots, handles),
          stackCatalogSetupLayer,
          dbConnectionLayer,
          runtimeInfoLayer,
          mockCommandSettings({ workdir: root, supabaseHome: root }),
          output.layer,
        );
        yield* Effect.gen(function* () {
          const setup = input(fs, path, root);
          yield* Effect.scoped(stackAcquireShadowDatabase(setup, { runtime: "native" }));

          const bypassed = yield* Effect.scoped(
            stackAcquireShadowDatabase(setup, { runtime: "native", bypassCache: true }),
          );
          expect(bypassed.restoredFromSnapshot).toBe(false);
          expect(bypassed.snapshotKey).toBeUndefined();

          const optOut = input(fs, path, root, {
            projectEnvValues: { SUPABASE_SHADOW_CACHE: "0" },
          });
          const disabled = yield* Effect.scoped(
            stackAcquireShadowDatabase(optOut, { runtime: "native" }),
          );
          expect(disabled.restoredFromSnapshot).toBe(false);
          expect(disabled.snapshotKey).toBeUndefined();
        }).pipe(Effect.provide(layers));
        for (const shadowRoot of roots) expect(yield* fs.exists(shadowRoot)).toBe(false);
        expect(output.stderrText).not.toContain("Failed to destroy");
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    180_000,
  );

  it.live(
    "recreates and republishes after a restored database fails readiness",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "stack-shadow-restore-fallback-",
        });
        const output = mockOutput();
        const setup = input(fs, path, root);
        const roots: string[] = [];
        const handles: Stack[] = [];
        const layers = Layer.mergeAll(
          recordingApi(roots, handles, 0, 1),
          stackCatalogSetupLayer,
          dbConnectionLayer,
          runtimeInfoLayer,
          mockCommandSettings({ workdir: root, supabaseHome: root }),
          output.layer,
        );
        yield* Effect.gen(function* () {
          const first = yield* Effect.scoped(
            stackAcquireShadowDatabase(setup, { runtime: "native" }),
          );
          expect(first.restoredFromSnapshot).toBe(false);
          const recoveredKey = yield* Effect.scoped(
            Effect.gen(function* () {
              const recovered = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(recovered.restoredFromSnapshot).toBe(false);
              expect(recovered.snapshotKey).toBeDefined();
              const status = yield* recovered.database.status;
              const sql = status.endpoints.find((endpoint) => endpoint.name === "sql");
              if (sql === undefined) return yield* Effect.die("missing SQL endpoint");
              const credentials = yield* recovered.database.credentials({ from: "host" });
              if (credentials.databaseUrl === undefined)
                return yield* Effect.die("missing database credentials");
              const connection = yield* parseConnectionString(credentials.databaseUrl);
              if (connection === undefined) return yield* Effect.die("invalid database URL");
              expect(sql.port).toBe(recovered.port);
              expect(connection.port).toBe(sql.port);
              expect(yield* query(recovered.url, "SELECT 1 AS ready")).toEqual([{ ready: 1 }]);
              return recovered.snapshotKey;
            }),
          );
          expect(output.stderrText).toContain("cached stack shadow baseline unusable");

          yield* Effect.scoped(
            Effect.gen(function* () {
              const warm = yield* stackAcquireShadowDatabase(setup, { runtime: "native" });
              expect(warm.restoredFromSnapshot).toBe(true);
              expect(warm.snapshotKey).toBe(recoveredKey);
              expect(yield* query(warm.url, "SELECT 1 AS ready")).toEqual([{ ready: 1 }]);
            }),
          );
        }).pipe(Effect.provide(layers));
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    180_000,
  );

  it.live(
    "destroys a shadow when its consumer fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-failure-" });
        const output = mockOutput();
        const roots: string[] = [];
        const handles: Stack[] = [];
        const result = yield* stackWithShadowDatabase(
          input(fs, path, root),
          (_handle) => Effect.fail("consumer failed"),
          { runtime: "native" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              recordingApi(roots, handles),
              stackCatalogSetupLayer,
              dbConnectionLayer,
              runtimeInfoLayer,
              mockCommandSettings({ workdir: root, supabaseHome: root }),
              output.layer,
            ),
          ),
          Effect.flip,
        );
        expect(result).toBe("consumer failed");
        for (const handle of handles)
          expect(yield* Effect.flip(handle.services.list)).toBeInstanceOf(StackError);
        expect(output.stderrText).not.toContain("Failed to destroy");
        expect(roots).toHaveLength(1);
        for (const root of roots) expect(yield* fs.exists(root)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    120_000,
  );

  it.live(
    "points at running stacks when the shadow PostgreSQL runs out of shared memory segments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-shm-" });
        const error = yield* stackWithShadowDatabase(input(fs, path, root), () => Effect.void, {
          runtime: "native",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              recordingApi(
                [],
                [],
                0,
                0,
                "database-primary failed: PostgreSQL exited with code 1: FATAL:  could not create shared memory segment: No space left on device",
              ),
              stackCatalogSetupLayer,
              dbConnectionLayer,
              runtimeInfoLayer,
              mockCommandSettings({ workdir: root, supabaseHome: root }),
              mockOutput().layer,
            ),
          ),
          Effect.flip,
        );

        expect(error).toMatchObject({
          suggestion: expect.stringMatching(
            /`supabase stack list`.*`supabase stack stop --stack <id>`.*`supabase stack prune --dry-run`/,
          ),
        });
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    120_000,
  );

  it.live(
    "reports a shadow whose destroy fails because its engine is unreachable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-unreachable-" });
        const output = mockOutput();
        // A real registration whose database creation fails fast and whose destroy fails with the engine unreachable.
        const api = Layer.effect(
          StackApi,
          Effect.gen(function* () {
            const real = yield* StackApi;
            return StackApi.of({
              ...real,
              create: (options) =>
                real.create(options).pipe(
                  Effect.map((stack) => ({
                    ...stack,
                    services: {
                      ...stack.services,
                      create: () =>
                        Effect.fail(new StackError({ operation: "create", message: "injected" })),
                    },
                    destroy: Effect.fail(
                      new StackError({
                        operation: "destroy",
                        message: "Docker CLI or daemon isn't reachable",
                        reason: "runtime-unavailable",
                      }),
                    ),
                  })),
                ),
            });
          }),
        ).pipe(Layer.provide(stackApiLayer), Layer.provide([BunServices.layer, BunCrypto.layer]));

        yield* stackWithShadowDatabase(input(fs, path, root), () => Effect.void, {
          runtime: "native",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              api,
              stackCatalogSetupLayer,
              dbConnectionLayer,
              runtimeInfoLayer,
              mockCommandSettings({ workdir: root, supabaseHome: root }),
              output.layer,
            ),
          ),
          Effect.flip,
        );

        expect(output.stderrText).toMatch(
          /Failed to destroy shadow stack [0-9a-f]{64}: Docker CLI or daemon isn't reachable\.\n/u,
        );
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000,
  );

  for (const target of [
    {
      name: "OrioleDB build",
      db: { major_version: 17, orioledb_version: orioledbConfigVersion, settings: {} },
      pin: orioledb,
    },
    { name: "stock Postgres 15 build", db: { major_version: 15, settings: {} }, pin: database15 },
    {
      name: "database build the project lock pins",
      db: { major_version: 17, settings: {} },
      pin: unbundled(selection.database),
      locked: true,
    },
  ]) {
    it.live(`creates the shadow database on the selected ${target.name}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-orioledb-pinned-" });
        const pins: ArtifactPin[] = [];
        if (target.locked === true) {
          yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, "supabase", "config.toml"),
            'project_id = "proj"\n',
          );
          yield* seedLock(root, (services) => ({
            ...services,
            database: { ...services.database, resolved: target.pin },
          })).pipe(
            Effect.provide(
              Layer.mergeAll(
                runtimeInfoLayer,
                mockCommandSettings({ workdir: root, supabaseHome: root }),
              ),
            ),
          );
        }
        // Stops at the database creation, so the test asserts the wiring without running OrioleDB.
        const capturingApi = Layer.effect(
          StackApi,
          Effect.gen(function* () {
            const api = yield* StackApi;
            return StackApi.of({
              ...api,
              create: (options) =>
                api.create(options).pipe(
                  Effect.map((stack) => ({
                    ...stack,
                    services: {
                      ...stack.services,
                      create: (creation) => {
                        if (creation.service === "database") pins.push(creation.pin);
                        return Effect.fail(
                          new StackError({ operation: "create", message: "captured" }),
                        );
                      },
                    },
                  })),
                ),
            });
          }),
        ).pipe(Layer.provide(stackApiLayer), Layer.provide(BunServices.layer));
        const base = input(fs, path, root);
        const setup = {
          ...base,
          db: target.db,
          setup: { ...base.setup, majorVersion: target.db.major_version },
        };

        yield* stackWithShadowDatabase(setup, () => Effect.void, { runtime: "native" }).pipe(
          Effect.provide(
            Layer.mergeAll(
              capturingApi,
              stackCatalogSetupLayer,
              dbConnectionLayer,
              runtimeInfoLayer,
              mockCommandSettings({ workdir: root, supabaseHome: root }),
              mockOutput().layer,
            ),
          ),
          Effect.exit,
        );

        expect(pins).toEqual([target.pin]);
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    );
  }

  for (const remote of [
    {
      title: "a linked diff whose remote block sets major 15 runs the remote major's bundled pin",
      major: 15,
      remoteDb: "major_version = 15",
      db: { major_version: 15, settings: {} },
      pin: database15,
    },
    {
      title: "a linked diff whose remote block sets major 17 keeps the lock's pin",
      major: 17,
      remoteDb: "major_version = 17",
      db: { major_version: 17, settings: {} },
      pin: unbundled(selection.database),
    },
    {
      title:
        "a linked diff whose remote block sets an OrioleDB version at the same major runs the bundled OrioleDB pin",
      major: 17,
      remoteDb: `orioledb_version = "${orioledbConfigVersion}"`,
      db: { major_version: 17, orioledb_version: orioledbConfigVersion, settings: {} },
      pin: orioledb,
    },
  ]) {
    it.live(remote.title, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-remote-major-" });
        const ref = "abcdefghijklmnopqrst";
        yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "supabase", "config.toml"),
          [
            `project_id = "${ref}"`,
            "[db]",
            "major_version = 17",
            `[remotes.${ref.slice(0, 4)}]`,
            `project_id = "${ref}"`,
            `[remotes.${ref.slice(0, 4)}.db]`,
            remote.remoteDb,
            "",
          ].join("\n"),
        );
        const settings = Layer.mergeAll(
          runtimeInfoLayer,
          mockCommandSettings({ workdir: root, supabaseHome: root }),
          cliConfigValuesTestLayer,
        );
        const locked = unbundled(selection.database);
        yield* seedLock(root, (services) => ({
          ...services,
          database: { ...services.database, resolved: locked },
        })).pipe(Effect.provide(settings));
        const context = yield* loadLocalProjectContext(root, (message) => message, ref).pipe(
          Effect.provide(settings),
        );
        expect(Option.isSome(context.resolvedConfig.appliedRemote)).toBe(true);
        expect(context.config.db.major_version).toBe(remote.major);
        expect(context.config.db.orioledb_version).toBe(remote.db.orioledb_version);

        const pins: ArtifactPin[] = [];
        const capturingApi = Layer.effect(
          StackApi,
          Effect.gen(function* () {
            const api = yield* StackApi;
            return StackApi.of({
              ...api,
              create: (options) =>
                api.create(options).pipe(
                  Effect.map((stack) => ({
                    ...stack,
                    services: {
                      ...stack.services,
                      create: (creation) => {
                        if (creation.service === "database") pins.push(creation.pin);
                        return Effect.fail(
                          new StackError({ operation: "create", message: "captured" }),
                        );
                      },
                    },
                  })),
                ),
            });
          }),
        ).pipe(Layer.provide(stackApiLayer), Layer.provide(BunServices.layer));
        const base = input(fs, path, root);

        yield* stackWithShadowDatabase(
          {
            ...base,
            db: remote.db,
            context,
            setup: { ...base.setup, majorVersion: remote.major },
          },
          () => Effect.void,
          { runtime: "native" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              capturingApi,
              stackCatalogSetupLayer,
              dbConnectionLayer,
              settings,
              mockOutput().layer,
            ),
          ),
          Effect.exit,
        );

        expect(pins).toEqual([remote.pin]);
      }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
    );
  }

  it.live("refuses webhooks with pg_net excluded before starting a shadow database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-preload-" });
      const roots: string[] = [];
      yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "supabase", "config.toml"),
        '[local.services.database]\nexclude_preload_libraries = ["pg_net"]\n',
      );
      const context = yield* loadLocalProjectContext(root, (message) => message).pipe(
        Effect.provide(
          Layer.mergeAll(
            runtimeInfoLayer,
            mockCommandSettings({ workdir: root, supabaseHome: root }),
            cliConfigValuesTestLayer,
          ),
        ),
      );
      const setup = { ...input(fs, path, root, { webhooksEnabled: true }), context };

      const error = yield* stackWithShadowDatabase(setup, () => Effect.void, {
        runtime: "native",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            recordingApi(roots, []),
            stackCatalogSetupLayer,
            dbConnectionLayer,
            runtimeInfoLayer,
            mockCommandSettings({ workdir: root, supabaseHome: root }),
            mockOutput().layer,
          ),
        ),
        Effect.flip,
      );

      expect(error.message).toContain("Database webhooks need pg_net; remove pg_net");
    }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
  );

  it.live("refuses an unpinned OrioleDB version before creating a shadow stack", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-orioledb-" });
      const output = mockOutput();
      const roots: string[] = [];
      const setup = {
        ...input(fs, path, root),
        db: { major_version: 17, orioledb_version: "17.0.0.000", settings: {} },
      };

      const error = yield* stackWithShadowDatabase(setup, () => Effect.void, {
        runtime: "native",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            recordingApi(roots, []),
            stackCatalogSetupLayer,
            dbConnectionLayer,
            runtimeInfoLayer,
            mockCommandSettings({ workdir: root, supabaseHome: root }),
            output.layer,
          ),
        ),
        Effect.flip,
      );

      expect(error.message).toContain(
        "db.orioledb_version (or SUPABASE_DB_ORIOLEDB_VERSION) = 17.0.0.000 is not an OrioleDB build this CLI ships",
      );
      expect(roots).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide([BunServices.layer, BunCrypto.layer])),
  );
});
