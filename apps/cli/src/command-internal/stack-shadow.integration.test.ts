import {
  StackError,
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
import {
  StackCatalogSetup,
  StackCatalogSetupError,
  stackCatalogSetupLayer,
} from "./stack-catalog-setup.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import {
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
  startsWithoutEngine = false,
) =>
  Layer.effect(
    StackApi,
    Effect.gen(function* () {
      const api = yield* StackApi;
      const failures = yield* Ref.make(restoreFailures);
      const readyFailures = yield* Ref.make(warmReadyFailures);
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
                  start: startsWithoutEngine
                    ? Effect.void
                    : startFailure === undefined
                      ? instance.start
                      : Effect.fail(new StackError({ operation: "start", message: startFailure })),
                  ready: Effect.gen(function* () {
                    if (startsWithoutEngine) return;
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
                  restoreSnapshot: (key: string) =>
                    Effect.gen(function* () {
                      const remaining = yield* Ref.getAndUpdate(failures, (value) =>
                        Math.max(0, value - 1),
                      );
                      if (remaining > 0)
                        return yield* new StackError({
                          operation: "restoreSnapshot",
                          message: "injected restore failure",
                        });
                      const restoredSnapshot = yield* instance.restoreSnapshot(key);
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
    "keeps the catalog setup's firewall advice when the shadow initialization fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-catalog-" });
        const error = yield* stackWithShadowDatabase(input(fs, path, root), () => Effect.void, {
          runtime: "native",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              recordingApi([], [], 0, 0, undefined, true),
              Layer.succeed(StackCatalogSetup, {
                apply: () =>
                  Effect.fail(
                    new StackCatalogSetupError({
                      message: "realtime.initialize exited with code 1",
                      suggestion: "check the host firewall",
                    }),
                  ),
              }),
              dbConnectionLayer,
              runtimeInfoLayer,
              mockCommandSettings({ workdir: root, supabaseHome: root }),
              mockOutput().layer,
            ),
          ),
          Effect.flip,
        );

        expect(error).toMatchObject({
          message: "realtime.initialize exited with code 1",
          suggestion: "check the host firewall",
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
