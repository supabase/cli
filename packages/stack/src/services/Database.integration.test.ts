import { PgClient } from "@effect/sql-pg";
import { NodeCrypto, NodeHttpClient, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Scope,
  Sink,
  Stream,
} from "effect";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { createHash } from "node:crypto";
import { createServer } from "node:http"; // oxlint-disable-line effecttsgo/node-builtin-import -- raw release fixture server.
import { createServer as createTcpServer } from "node:net"; // oxlint-disable-line effecttsgo/node-builtin-import -- a foreign process taking the reserved port.
import { SLIM_NATIVE_SUPABASE_S3_MIRROR } from "../Artifacts.ts";
import { DEFAULT_POSTGRES_ROOT_KEY } from "../Defaults.ts";
import { failureKind } from "../FailureKind.ts";
import { makeStandaloneService } from "../../tests/standalone-service.ts";
import { databaseIdentity, recordDatabaseIdentity } from "../internal/database-reuse.ts";
import { holdSchemaWriter, readSchemaWriters } from "../internal/schema-writers.ts";
import { makeDatabase, type BackendEndpoint, type PinnedDatabaseConfig } from "./Database.ts";
import { makeDockerDatabaseRoot, runEngine } from "../../tests/docker-fixture.ts";
import { observeContainerStop, cleanStopEvents } from "../../tests/engine-events.ts";
import { engineTarget, testEngine } from "../../tests/engine-target.ts";
import { testArtifactCacheRoot } from "../../tests/artifact-cache.ts";
import { database15, orioledb, selection } from "../../tests/pins.ts";
import { makeManualClock } from "../../tests/manual-clock.ts";

const config: PinnedDatabaseConfig = {
  pin: selection.database,
  databasePassword: Redacted.make("supabase-test-password"),
  jwtSecret: Redacted.make("supabase-test-jwt-secret"),
  jwtExpiry: 3600,
  rootKey: Redacted.make("a".repeat(64)),
};

const artifactCacheRoot = testArtifactCacheRoot;

const query = <Row extends object = object>(
  endpoint: BackendEndpoint,
  password: Redacted.Redacted<string> | undefined,
  statement: string,
  database = "postgres",
  username = "supabase_admin",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        PgClient.layer({
          host: endpoint.host,
          port: endpoint.port,
          database,
          username,
          ...(password === undefined ? {} : { password }),
        }),
      );
      return yield* Context.get(services, PgClient.PgClient).unsafe<Row>(statement);
    }),
  );

describe("database component", { timeout: 180_000 }, () => {
  for (const target of [
    { runtime: "native", version: "17", pin: selection.database },
    { runtime: testEngine, version: "15", pin: database15 },
    { runtime: testEngine, version: "17", pin: selection.database },
  ] as const)
    it.live(
      `preserves default encryption keys and Vault secrets after ${target.runtime} PostgreSQL ${target.version} recreation`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root =
              target.runtime !== "native"
                ? yield* makeDockerDatabaseRoot("stack-default-key-", "default-key-test")
                : yield* fs.makeTempDirectoryScoped({ prefix: "stack-default-key-" });
            const recipe = yield* makeDatabase({
              claimNativePort: () => Effect.succeed(true),
              stackId: "default-key-test",
              instanceId: "database",
              root,
              cacheRoot: artifactCacheRoot,
              runtime: target.runtime,
              ...(target.runtime !== "native" ? { engineTarget } : {}),
            });
            const defaults: PinnedDatabaseConfig = {
              healthTimeoutMs: 120_000,
              pin: target.pin,
              databasePassword: config.databasePassword,
              jwtSecret: config.jwtSecret,
              jwtExpiry: config.jwtExpiry,
            };
            const service = yield* makeStandaloneService(recipe.definition, {
              id: "database",
              config: defaults,
            });
            yield* service.start;
            yield* service.ready;
            expect(yield* fs.readFileString(path.join(root, "database", "pgsodium_root.key"))).toBe(
              DEFAULT_POSTGRES_ROOT_KEY,
            );
            const endpoint = yield* recipe.endpoint;
            yield* query(
              endpoint,
              defaults.databasePassword,
              "CREATE EXTENSION IF NOT EXISTS pgsodium",
            );
            yield* query(
              endpoint,
              defaults.databasePassword,
              "CREATE EXTENSION IF NOT EXISTS supabase_vault",
            );
            const derivation = "SELECT encode(pgsodium.derive_key(1), 'hex') AS key";
            const originalKey = yield* query(endpoint, defaults.databasePassword, derivation);
            yield* query(
              endpoint,
              defaults.databasePassword,
              "SELECT vault.create_secret('preserved-value', 'persistence-probe')",
            );
            expect(
              yield* query(
                endpoint,
                defaults.databasePassword,
                "SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'persistence-probe'",
              ),
            ).toEqual([{ decrypted_secret: "preserved-value" }]);
            yield* service.stop;
            yield* service.start;
            yield* service.ready;
            const restarted = yield* recipe.endpoint;
            expect(yield* query(restarted, defaults.databasePassword, derivation)).toEqual(
              originalKey,
            );
            expect(
              yield* query(
                restarted,
                defaults.databasePassword,
                "SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'persistence-probe'",
              ),
            ).toEqual([{ decrypted_secret: "preserved-value" }]);
            if (target.runtime === "native") {
              const second = yield* makeDatabase({
                claimNativePort: () => Effect.succeed(true),
                stackId: "default-key-test",
                instanceId: "database-second",
                root,
                cacheRoot: artifactCacheRoot,
                runtime: target.runtime,
              });
              const secondService = yield* makeStandaloneService(second.definition, {
                id: "database-second",
                config: { ...defaults, rootKey: Redacted.make("b".repeat(64)) },
              });
              yield* secondService.start;
              yield* secondService.ready;
              const secondEndpoint = yield* second.endpoint;
              yield* query(
                secondEndpoint,
                defaults.databasePassword,
                "CREATE EXTENSION IF NOT EXISTS pgsodium",
              );
              expect(
                yield* query(secondEndpoint, defaults.databasePassword, derivation),
              ).not.toEqual(originalKey);
              yield* secondService.destroy;
            }
            yield* service.destroy;
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
          ),
        ),
    );

  it.live("refuses initialized data with no or another identity before preparing an artifact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-line-" });
        const recipe = yield* makeDatabase({
          claimNativePort: () => Effect.succeed(true),
          stackId: "database-line-test",
          instanceId: "database",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
        });
        const prepare = recipe.definition.prepare;
        if (prepare === undefined) return yield* Effect.die("database recipe has no prepare");
        const instanceRoot = path.join(root, "database");
        const orioledbConfig: PinnedDatabaseConfig = { ...config, pin: orioledb };
        const recreate =
          "run `supabase stack destroy --stack database-line-test` to recreate the stack — this permanently deletes its local database data";
        yield* fs.makeDirectory(path.join(instanceRoot, "data"), { recursive: true });
        yield* fs.writeFileString(path.join(instanceRoot, "data", "PG_VERSION"), "17\n");
        expect((yield* Effect.flip(prepare(orioledbConfig))).message).toContain(
          `PostgreSQL data has no recorded identity, but OrioleDB build ${orioledb.upstreamVersion} was requested; ${recreate}`,
        );

        yield* recordDatabaseIdentity(
          fs,
          path,
          instanceRoot,
          databaseIdentity(selection.database.upstreamVersion),
        );
        yield* fs.writeFileString(
          path.join(instanceRoot, ".supabase-database-ready.json"),
          '{"runtime":"native","profile":"supabase"}',
        );
        expect((yield* Effect.flip(prepare(orioledbConfig))).message).toContain(
          `PostgreSQL data was initialized by stock PostgreSQL build ${selection.database.upstreamVersion}, but OrioleDB build ${orioledb.upstreamVersion} was requested; keep this data by pinning \`local.services.database.version\` to \`"${selection.database.upstreamVersion}"\` and removing any \`db.orioledb_version\` in your config file, or ${recreate}`,
        );
        expect(
          (yield* Effect.flip(
            prepare({
              ...config,
              pin: { ...selection.database, upstreamVersion: "17.99.0.001" },
            }),
          )).message,
        ).toContain(
          `stock PostgreSQL build 17.99.0.001 was requested; keep this data by pinning \`local.services.database.version\` to \`"${selection.database.upstreamVersion}"\``,
        );

        yield* fs.writeFileString(
          path.join(instanceRoot, ".supabase-database-ready.json"),
          '{"runtime":"docker","profile":"supabase"}',
        );
        expect((yield* Effect.flip(prepare(config))).message).toContain(
          `Initialized database data is for the docker runtime, but the native runtime was requested; ${recreate}`,
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live("keeps a reset from forgetting the record of a writer that is still migrating", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-reset-" });
      const recipe = yield* makeDatabase({
        claimNativePort: () => Effect.succeed(true),
        stackId: "database-reset-test",
        instanceId: "database",
        root,
        cacheRoot: artifactCacheRoot,
        runtime: "native",
      });
      const instanceRoot = path.join(root, "database");
      const scope = yield* Scope.make();
      const reset = recipe.resetData({ id: "database", config, scope });
      yield* fs.makeDirectory(path.join(instanceRoot, "data"), { recursive: true });
      yield* fs.writeFileString(path.join(instanceRoot, "data", "PG_VERSION"), "17\n");

      const migrating = yield* Scope.make();
      yield* holdSchemaWriter(fs, path, {
        stackId: "database-reset-test",
        instanceRoot,
        service: "auth",
        version: "v2.198.0",
      }).pipe(Scope.provide(migrating));

      const manual = yield* makeManualClock;
      const blocked = yield* reset.pipe(
        Effect.provideService(Clock.Clock, manual.clock),
        Effect.flip,
        Effect.forkChild,
      );
      yield* manual.sleeping(50);
      yield* manual.advance(61_000);
      expect((yield* Fiber.join(blocked)).message).toContain("locked by another operation");
      expect(yield* readSchemaWriters(fs, path, instanceRoot)).toEqual({ auth: "v2.198.0" });
      expect(yield* fs.exists(path.join(instanceRoot, "data", "PG_VERSION"))).toBe(true);

      yield* Scope.close(migrating, Exit.void);
      yield* reset;
      expect(yield* readSchemaWriters(fs, path, instanceRoot)).toEqual({});
      expect(yield* fs.exists(path.join(instanceRoot, "data"))).toBe(false);
      for (const name of ["schema-writers.lock", "schema-writer-auth.lock"])
        expect(yield* fs.exists(path.join(instanceRoot, name)), name).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live("resumes an interrupted stock native first start and refuses it for OrioleDB", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-resume-" });
        const recipe = yield* makeDatabase({
          claimNativePort: () => Effect.succeed(true),
          stackId: "database-resume-test",
          instanceId: "database",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
        });
        const prepare = recipe.definition.prepare;
        if (prepare === undefined) return yield* Effect.die("database recipe has no prepare");
        const service = yield* makeStandaloneService(recipe.definition, {
          id: "database",
          config: { ...config, healthTimeoutMs: 120_000 },
        });
        yield* service.start;
        yield* service.ready;
        yield* service.stop;
        // A restart can pass prepare before the first start writes readiness; launch checks again.
        const prepared = yield* makeStandaloneService(
          { ...recipe.definition, prepare: () => Effect.void },
          { id: "database", config: { ...config, pin: orioledb } },
        );
        expect(
          (yield* Effect.flip(prepared.start.pipe(Effect.andThen(prepared.ready)))).message,
        ).toContain(`OrioleDB build ${orioledb.upstreamVersion} was requested`);
        expect(yield* fs.readFileString(path.join(root, "database", "data", "PG_VERSION"))).toBe(
          "17\n",
        );
        // The identity is recorded before initdb writes any data, so an interrupted first start has it.
        const recorded = yield* fs.stat(
          path.join(root, "database", ".supabase-database-identity.json"),
        );
        const initialized = yield* fs.stat(path.join(root, "database", "data", "PG_VERSION"));
        expect(Option.getOrThrow(recorded.mtime).getTime()).toBeLessThanOrEqual(
          Option.getOrThrow(initialized.mtime).getTime(),
        );
        // Initialized data without its readiness marker is what an interrupted first start leaves.
        yield* fs.remove(path.join(root, "database", ".supabase-database-ready.json"));

        expect((yield* Effect.flip(prepare({ ...config, pin: orioledb }))).message).toContain(
          `initialized by stock PostgreSQL build ${selection.database.upstreamVersion}, but OrioleDB build ${orioledb.upstreamVersion} was requested`,
        );
        yield* service.start;
        yield* service.ready;
        expect(yield* fs.exists(path.join(root, "database", ".supabase-database-ready.json"))).toBe(
          true,
        );
        yield* service.destroy;
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live(
    "restarts initialized data on a new release revision of its build and refuses another build",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const published = selection.database;
          const releaseVersion = (revision: number) => `${published.upstreamVersion}-r${revision}`;
          const nextRevision = published.revision + 1;
          const upstreamReleases = "https://github.com/supabase/slim-services/releases/download";
          const assetPath = (revision: number, target: string, extension: string) =>
            `/postgres-${releaseVersion(revision)}/postgres-${releaseVersion(revision)}-${target}.${extension}`;
          // The next revision is the published archive under a manifest that names the new revision.
          const targets = ["darwin-arm64", "linux-amd64", "linux-arm64"] as const;
          const manifestJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
          const client = HttpClient.filterStatusOk(
            HttpClient.followRedirects(yield* HttpClient.HttpClient),
          );
          const manifests = new Map<string, string>();
          const manifestPins = new Map<string, string>();
          for (const target of targets) {
            const publishedVersion = releaseVersion(published.revision);
            const body = yield* Effect.firstSuccessOf(
              [
                `${upstreamReleases}${assetPath(published.revision, target, "manifest.json")}`,
                `${SLIM_NATIVE_SUPABASE_S3_MIRROR}/postgres/${publishedVersion}/postgres-${publishedVersion}-${target}.manifest.json`,
              ].map((url) => client.get(url).pipe(Effect.flatMap((response) => response.text))),
            );
            expect(createHash("sha256").update(body).digest("hex")).toBe(
              published.natives[target].manifest,
            );
            const manifest = yield* Schema.decodeEffect(manifestJson)(body);
            const text = yield* Schema.encodeEffect(manifestJson)({
              ...manifest,
              version: releaseVersion(nextRevision),
            });
            manifests.set(assetPath(nextRevision, target, "manifest.json"), text);
            manifestPins.set(target, createHash("sha256").update(text).digest("hex"));
          }
          const releaseServer = createServer((request, response) => {
            const pathname = request.url ?? "";
            const manifest = manifests.get(pathname);
            if (manifest !== undefined) return response.end(manifest);
            response.writeHead(302, {
              location: `${upstreamReleases}${pathname.replaceAll(releaseVersion(nextRevision), releaseVersion(published.revision))}`,
            });
            return response.end();
          });
          const releasesPort = yield* Effect.acquireRelease(
            Effect.callback<number>((resume) => {
              releaseServer.listen(0, "127.0.0.1", () => {
                const address = releaseServer.address();
                resume(
                  Effect.succeed(
                    typeof address === "object" && address !== null ? address.port : 0,
                  ),
                );
              });
            }),
            () =>
              Effect.callback<void>((resume) => {
                releaseServer.close(() => resume(Effect.void));
              }),
          );
          const pinFor = (target: (typeof targets)[number]) => ({
            ...published.natives[target],
            manifest: manifestPins.get(target) ?? "",
          });
          const nextPin = {
            ...published,
            revision: nextRevision,
            natives: {
              "darwin-arm64": pinFor("darwin-arm64"),
              "linux-amd64": pinFor("linux-amd64"),
              "linux-arm64": pinFor("linux-arm64"),
            },
          };

          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-revision-" });
          const recipe = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "database-revision-test",
            instanceId: "database",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          });
          const withReleases = Effect.provide(
            ConfigProvider.layerAdd(
              ConfigProvider.fromEnvRecord({
                SUPABASE_INTERNAL_SLIM_RELEASES_URL: `http://127.0.0.1:${releasesPort}`,
              }),
              { asPrimary: true },
            ),
          );
          yield* Effect.gen(function* () {
            const service = yield* makeStandaloneService(recipe.definition, {
              id: "database",
              config: { ...config, healthTimeoutMs: 120_000 },
            });
            yield* service.start;
            yield* service.ready;
            yield* query(
              yield* recipe.endpoint,
              config.databasePassword,
              "CREATE TABLE revision_rows AS SELECT 'kept' AS value",
            );
            yield* service.stop;

            const restartConfig = { ...config, healthTimeoutMs: 120_000 };
            const otherBuild = { ...published, upstreamVersion: "17.99.0.001" };
            expect(
              (yield* service.restart({ ...restartConfig, pin: otherBuild }).pipe(Effect.flip))
                .message,
            ).toContain("stock PostgreSQL build 17.99.0.001 was requested");

            yield* service.restart({ ...restartConfig, pin: nextPin });
            yield* service.ready;
            expect(
              yield* query(
                yield* recipe.endpoint,
                config.databasePassword,
                "SELECT value FROM revision_rows",
              ),
            ).toEqual([{ value: "kept" }]);
            yield* service.destroy;
          }).pipe(withReleases);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
    { timeout: 300_000 },
  );

  it.live(
    "starts on another loopback port when a foreign process takes the reserved one first",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-port-" });
          const foreign = createTcpServer();
          yield* Effect.addFinalizer(() => Effect.sync(() => foreign.close()));
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const claimed: Array<number> = [];
          // The launch payload reaches the launcher after the reservation's placeholder released
          // the port and before PostgreSQL binds it, so binding there is the race a foreign
          // process on the machine could win, without any timing.
          const spawner = ChildProcessSpawner.make((command) =>
            delegate.spawn(command).pipe(
              Effect.map((handle) => ({
                ...handle,
                getInputFd: (fd: number) => {
                  const sink = handle.getInputFd(fd);
                  if (fd !== 4) return sink;
                  return Sink.mapInputEffect(sink, (bytes) =>
                    Effect.gen(function* () {
                      const payload = yield* Schema.decodeEffect(
                        Schema.fromJsonString(
                          Schema.Struct({ args: Schema.optionalKey(Schema.Array(Schema.String)) }),
                        ),
                      )(new TextDecoder().decode(bytes)).pipe(Effect.orDie);
                      const args = payload.args ?? [];
                      const portFlag = args.indexOf("-p");
                      if (
                        foreign.listening ||
                        // The configuration probe (`-C`) runs before the port is released.
                        args.includes("-C") ||
                        portFlag < 0
                      )
                        return bytes;
                      const port = Number(args[portFlag + 1]);
                      yield* Effect.callback<void>((resume) => {
                        foreign.once("error", (cause) => resume(Effect.die(cause)));
                        foreign.listen(port, "127.0.0.1", () => resume(Effect.void));
                      });
                      return bytes;
                    }),
                  );
                },
              })),
            ),
          );
          const database = yield* makeDatabase({
            claimNativePort: (_key, port) =>
              Effect.sync(() => {
                claimed.push(port);
                return true;
              }),
            stackId: "stack-integration",
            instanceId: "port",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:port",
            config,
          });
          yield* service.start;
          yield* service.ready;
          const endpoint = yield* database.endpoint;
          expect(foreign.listening).toBe(true);
          expect(endpoint.port).not.toBe(claimed[0]);
          expect(yield* query(endpoint, config.databasePassword, "SELECT 1 AS ok")).toEqual([
            { ok: 1 },
          ]);
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
  );

  it.live(
    "requires a password from every role, supabase_admin included, on the native SQL endpoint",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-hba-" });
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "hba",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          });
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:hba",
            config,
          });
          yield* service.start;
          yield* service.ready;
          const endpoint = yield* database.endpoint;
          expect(endpoint.kind).toBe("tcp");
          // The socket trusts supabase_admin for health; the endpoint behind the SQL relay does not.
          expect(yield* query(endpoint, config.databasePassword, "SELECT 1 AS ok")).toEqual([
            { ok: 1 },
          ]);
          for (const password of [undefined, Redacted.make("wrong-password")])
            expect(
              yield* query(endpoint, password, "SELECT 1").pipe(
                Effect.exit,
                Effect.map(Exit.isFailure),
              ),
            ).toBe(true);
          expect(
            yield* query(
              endpoint,
              config.databasePassword,
              "SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'",
            ),
          ).toEqual([{ rolsuper: false }]);
          const rejected = yield* query(
            endpoint,
            Redacted.make("wrong-password"),
            "SELECT 1",
            "postgres",
            "postgres",
          ).pipe(Effect.flip);
          expect(Predicate.isTagged(rejected.reason, "AuthenticationError")).toBe(true);
          yield* query(endpoint, config.databasePassword, "CREATE EXTENSION dblink");
          yield* query(
            endpoint,
            config.databasePassword,
            "CREATE ROLE dblink_probe LOGIN PASSWORD 'probe-password'",
          );
          const connected = yield* query(
            endpoint,
            config.databasePassword,
            "SELECT dblink_connect(format('host=%s port=%s dbname=postgres user=dblink_probe password=probe-password', current_setting('unix_socket_directories'), current_setting('port'))) AS status",
            "postgres",
            "postgres",
          );
          expect(connected).toEqual([{ status: "OK" }]);
          const rotated = Redacted.make("rotated-password");
          yield* service.restart({ ...config, databasePassword: rotated });
          yield* service.ready;
          const rotatedEndpoint = yield* database.endpoint;
          expect(
            yield* query(rotatedEndpoint, rotated, "SELECT 1 AS ok", "postgres", "postgres"),
          ).toEqual([{ ok: 1 }]);
          expect(yield* query(rotatedEndpoint, rotated, "SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
          expect(
            yield* query(rotatedEndpoint, config.databasePassword, "SELECT 1").pipe(
              Effect.exit,
              Effect.map(Exit.isFailure),
            ),
          ).toBe(true);
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
  );

  it.live("native PostgreSQL verifies outbound HTTPS against the configured CA bundle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const certs = yield* path.fromFileUrl(new URL("../../tests/certs", import.meta.url));
        const key = yield* fs.readFileString(path.join(certs, "localhost.key"));
        const serveHttps = (certificate: string) =>
          fs.readFileString(path.join(certs, certificate)).pipe(
            Effect.flatMap((cert) =>
              Effect.acquireRelease(
                Effect.try(() =>
                  Bun.serve({
                    hostname: "127.0.0.1",
                    port: 0,
                    tls: { key, cert },
                    fetch: () => new Response("verified"),
                  }),
                ),
                (server) => Effect.promise(() => server.stop(true)),
              ),
            ),
          );
        const trusted = yield* serveHttps("trusted.crt");
        const untrusted = yield* serveHttps("untrusted.crt");
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-tls-" });
        const bundle = path.join(root, "trusted.crt");
        yield* fs.copyFile(path.join(certs, "trusted.crt"), bundle);
        yield* fs.chmod(bundle, 0o644);
        const database = yield* makeDatabase({
          claimNativePort: () => Effect.succeed(true),
          stackId: "stack-database-tls",
          instanceId: "tls",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
        });
        const service = yield* makeStandaloneService(database.definition, {
          id: "database:tls",
          config,
        });
        yield* service.start.pipe(
          Effect.provide(
            ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord({ SSL_CERT_FILE: bundle }), {
              asPrimary: true,
            }),
          ),
        );
        yield* service.ready;
        const endpoint = yield* database.endpoint;
        yield* query(
          endpoint,
          config.databasePassword,
          "CREATE EXTENSION http WITH SCHEMA extensions",
        );
        yield* query(endpoint, config.databasePassword, "CREATE EXTENSION pg_net");
        expect(
          yield* query(
            endpoint,
            config.databasePassword,
            `SELECT status, content FROM extensions.http_get('https://127.0.0.1:${trusted.port}/')`,
          ),
        ).toEqual([{ status: 200, content: "verified" }]);
        const [request] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ id: Schema.String })]),
        )(
          yield* query(
            endpoint,
            config.databasePassword,
            `SELECT net.http_get('https://127.0.0.1:${trusted.port}/')::text AS id`,
          ),
        );
        expect(
          yield* query(
            endpoint,
            config.databasePassword,
            `SELECT status, message, (response).status_code FROM net._http_collect_response(${request.id}, async := false)`,
          ),
        ).toEqual([{ status: "SUCCESS", message: "ok", status_code: 200 }]);
        const rejected = yield* query(
          endpoint,
          config.databasePassword,
          `SELECT status FROM extensions.http_get('https://127.0.0.1:${untrusted.port}/')`,
        ).pipe(Effect.flip);
        expect(rejected.reason.cause).toMatchObject({
          message: expect.stringContaining("self-signed certificate"),
        });
        yield* service.destroy;
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live(
    "native PostgreSQL defaults SSL_CERT_FILE to a host CA bundle and resolves each SSL_CERT_DIR entry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-trust-env-" });
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-database-trust-env",
            instanceId: "trust-env",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          });
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:trust-env",
            config,
          });
          yield* service.start.pipe(
            Effect.provide(
              ConfigProvider.layerAdd(
                ConfigProvider.fromEnvRecord(
                  { SSL_CERT_FILE: "", SSL_CERT_DIR: ":certs-a::certs-b" },
                  { preserveEmptyStrings: true },
                ),
                { asPrimary: true },
              ),
            ),
          );
          yield* service.ready;
          const endpoint = yield* database.endpoint;
          yield* query(
            endpoint,
            config.databasePassword,
            "CREATE TABLE server_env (file text, dir text)",
          );
          yield* query(
            endpoint,
            config.databasePassword,
            `COPY server_env FROM PROGRAM 'printf "%s\\t%s\\n" "$SSL_CERT_FILE" "$SSL_CERT_DIR"'`,
          );
          const [serverEnv] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ file: Schema.String, dir: Schema.String })]),
          )(yield* query(endpoint, config.databasePassword, "SELECT file, dir FROM server_env"));
          expect({ ...serverEnv, exists: yield* fs.exists(serverEnv.file) }).toEqual({
            file: expect.stringMatching(/^\//u),
            exists: true,
            dir: `:${path.resolve("certs-a")}::${path.resolve("certs-b")}`,
          });
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
  );

  for (const [version, pin] of [
    ["15", database15],
    ["17", selection.database],
  ] as const)
    it.live(`runs native PostgreSQL ${version} cron jobs in supautils-guarded workers`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-cron-" });
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "cron",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          });
          const databaseConfig = { ...config, pin };
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:cron",
            config: databaseConfig,
          });
          yield* service.start;
          yield* service.ready;
          const endpoint = yield* database.endpoint;
          const asPostgres = (statement: string) =>
            query(endpoint, config.databasePassword, statement, "postgres", "postgres");
          yield* asPostgres("CREATE EXTENSION pg_cron");
          yield* query(
            endpoint,
            config.databasePassword,
            `CREATE FUNCTION report_cron_run() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              PERFORM pg_notify('cron_runs', (SELECT jobname FROM cron.job WHERE jobid = NEW.jobid)
                || ': ' || NEW.status || ': ' || coalesce(NEW.return_message, ''));
              RETURN NEW;
            END $$`,
          );
          yield* query(
            endpoint,
            config.databasePassword,
            `CREATE TRIGGER report_cron_run AFTER INSERT OR UPDATE ON cron.job_run_details
              FOR EACH ROW WHEN (NEW.status IN ('succeeded', 'failed'))
              EXECUTE FUNCTION report_cron_run()`,
          );
          const sql = Context.get(
            yield* Layer.build(
              PgClient.layer({
                host: endpoint.host,
                port: endpoint.port,
                database: "postgres",
                username: "supabase_admin",
                password: config.databasePassword,
              }),
            ),
            PgClient.PgClient,
          );
          const cronRun = (name: string, command: string) =>
            Effect.gen(function* () {
              /* Jobs repeat every second, so a run reported before LISTEN is ready is not lost. */
              const run = yield* sql.listen("cron_runs").pipe(
                Effect.map((notifications) =>
                  Stream.fromQueue(notifications).pipe(
                    Stream.map((notification) => notification.payload),
                    Stream.filter((message) => message.startsWith(`${name}: `)),
                  ),
                ),
                Stream.unwrap,
                Stream.runHead,
                Effect.forkScoped({ startImmediately: true }),
              );
              yield* asPostgres(`SELECT cron.schedule('${name}', '1 seconds', $$${command}$$)`);
              const message = yield* Fiber.join(run).pipe(Effect.timeout("60 seconds"));
              yield* asPostgres(`SELECT cron.unschedule('${name}')`);
              return Option.getOrElse(message, () => "");
            });
          expect(yield* cronRun("own_job", "SELECT 1")).toContain("own_job: succeeded");
          expect(yield* cronRun("reserved_role", "ALTER ROLE anon LOGIN")).toContain(
            'reserved_role: failed: ERROR: "anon" is a reserved role',
          );
          const settings = Effect.flatMap(database.endpoint, (current) =>
            query<{ workers: string; cron: string; preload: string }>(
              current,
              config.databasePassword,
              "SELECT current_setting('max_worker_processes') AS workers, current_setting('cron.use_background_workers') AS cron, current_setting('shared_preload_libraries') AS preload",
            ),
          );
          const [initial] = yield* settings;
          expect(initial).toMatchObject({ workers: "17", cron: "on" });
          yield* service.restart({ ...databaseConfig, stopGraceSeconds: 0 });
          yield* service.ready;
          const [shadow] = yield* settings;
          expect(shadow).toMatchObject({ workers: "8", cron: "off" });
          expect(initial?.preload).toBe(`${shadow?.preload},supautils`);
          yield* query(
            yield* database.endpoint,
            config.databasePassword,
            "ALTER SYSTEM SET max_worker_processes = 32",
          );
          yield* service.restart(databaseConfig);
          yield* service.ready;
          expect(yield* settings).toMatchObject([{ workers: "32", cron: "on" }]);
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
    );

  it.live("excludes preload libraries and refuses to drop one an installed extension needs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-preload-" });
        const database = yield* makeDatabase({
          stackId: "stack-integration",
          instanceId: "preload",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
          claimNativePort: () => Effect.succeed(true),
        });
        const excluding = {
          ...config,
          // plpgsql is preloaded and always installed, but loads on demand, so the guard skips it.
          excludedPreloadLibraries: ["plpgsql", "plpgsql_check", "pg_cron", "pg_net"],
        };
        const service = yield* makeStandaloneService(database.definition, {
          id: "database:preload",
          config: excluding,
        });
        yield* service.start;
        yield* service.ready;
        const run = <Row extends object = object>(statement: string) =>
          Effect.flatMap(database.endpoint, (endpoint) =>
            query<Row>(endpoint, config.databasePassword, statement),
          );
        const loaded = run<{ preload: string; workers: string }>(
          `SELECT current_setting('shared_preload_libraries') AS preload,
            (SELECT count(*) FROM pg_stat_activity
              WHERE backend_type ILIKE 'pg_cron%' OR backend_type ILIKE 'pg_net%')::text AS workers`,
        );
        const [main] = yield* loaded;
        expect(main?.workers).toBe("0");
        expect(main?.preload.split(",")).toContain("supautils");
        expect(
          main?.preload
            .split(",")
            .filter((library) => excluding.excludedPreloadLibraries.includes(library)),
        ).toEqual([]);
        yield* run("CREATE EXTENSION plpgsql_check");
        yield* run(
          "CREATE FUNCTION preload_probe() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN missing_column; END $$",
        );
        const [report] = yield* run<{ report: string }>(
          "SELECT plpgsql_check_function('preload_probe()') AS report",
        );
        expect(report?.report).toContain("missing_column");
        yield* service.restart({ ...excluding, stopGraceSeconds: 0 });
        yield* service.ready;
        const [shadow] = yield* loaded;
        expect(`${shadow?.preload},supautils`).toBe(main?.preload);
        yield* service.restart({ ...config, excludedPreloadLibraries: [] });
        yield* service.ready;
        yield* run("CREATE DATABASE app");
        yield* Effect.flatMap(database.endpoint, (endpoint) =>
          query(endpoint, config.databasePassword, "CREATE EXTENSION pg_net", "app"),
        );
        yield* service.restart(excluding);
        const refused = yield* Effect.flip(service.ready);
        expect(String(refused.message)).toContain(
          "Extensions pg_net (app) are installed but their libraries are excluded",
        );
        expect(failureKind(refused)).toBe("preload-excluded");
        yield* service.restart({ ...config, excludedPreloadLibraries: [] });
        yield* service.ready;
        yield* Effect.flatMap(database.endpoint, (endpoint) =>
          query(endpoint, config.databasePassword, "DROP EXTENSION pg_net", "app"),
        );
        yield* run("CREATE DATABASE closed");
        yield* run("ALTER DATABASE closed ALLOW_CONNECTIONS false");
        yield* service.restart(excluding);
        const unchecked = yield* Effect.flip(service.ready);
        expect(String(unchecked.message)).toContain("Databases closed do not allow connections");
        expect(failureKind(unchecked)).toBe("preload-excluded");
        yield* service.destroy;
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live("loads plpgsql_check per session or shared as configured", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-plpgsql-check-" });
        const database = yield* makeDatabase({
          stackId: "stack-integration",
          instanceId: "plpgsql-check",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
          claimNativePort: () => Effect.succeed(true),
        });
        const service = yield* makeStandaloneService(database.definition, {
          id: "database:plpgsql-check",
          config: { ...config, plpgsqlCheckPreload: "session" },
        });
        yield* service.start;
        yield* service.ready;
        const run = <Row extends object = object>(statement: string) =>
          Effect.flatMap(database.endpoint, (endpoint) =>
            query<Row>(endpoint, config.databasePassword, statement),
          );
        const placement = run<{ shared: string; session: string }>(
          `SELECT current_setting('shared_preload_libraries') AS shared,
            current_setting('session_preload_libraries') AS session`,
        );
        const [session] = yield* placement;
        expect(session?.shared.split(",").map((library) => library.trim())).not.toContain(
          "plpgsql_check",
        );
        expect(session?.session.split(",").map((library) => library.trim())).toContain(
          "plpgsql_check",
        );
        yield* run("CREATE EXTENSION plpgsql_check");
        yield* run(
          "CREATE FUNCTION profiled() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$",
        );
        // The profiler only records calls made after its library loaded, so a count proves preload.
        yield* run(`CREATE FUNCTION profile_once() RETURNS text LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM set_config('plpgsql_check.profiler', 'on', false);
            PERFORM profiled();
            RETURN (SELECT coalesce(sum(exec_stmts), 0)::text
              FROM plpgsql_profiler_function_tb('profiled()'));
          END $$`);
        const [profile] = yield* run<{ executed: string }>("SELECT profile_once() AS executed");
        expect(Number(profile?.executed)).toBeGreaterThan(0);
        yield* service.restart({ ...config, plpgsqlCheckPreload: "shared" });
        yield* service.ready;
        const [shared] = yield* placement;
        expect(shared?.shared.split(",").map((library) => library.trim())).toContain(
          "plpgsql_check",
        );
        expect(shared?.session.split(",").map((library) => library.trim())).not.toContain(
          "plpgsql_check",
        );
        yield* service.destroy;
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live("bounds the native configuration probe before first boot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-probe-" });
        const database = yield* makeDatabase({
          claimNativePort: () => Effect.succeed(true),
          stackId: "stack-integration",
          instanceId: "probe",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: "native",
        });
        const service = yield* makeStandaloneService(database.definition, {
          id: "database:probe",
          config: { ...config, healthTimeoutMs: 0 },
        });
        const failure = yield* service.start.pipe(Effect.flip);
        expect(String(failure)).toContain("PostgreSQL configuration probe timed out");
        expect(yield* fs.readDirectory(`${root}/probe/data`)).toEqual([]);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );

  it.live(
    "replaces a socket directory a killed owner left behind and removes its own on stop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-leftover-" });
          // The derived name is computed here independently of production code.
          const socketDirectory = `${yield* fs.realPath("/tmp")}/supabase-${process.getuid?.() ?? 0}/pg-${createHash(
            "sha256",
          )
            .update(`${root}\0leftover`)
            .digest("hex")
            .slice(0, 16)}`;
          yield* fs.makeDirectory(socketDirectory, { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(`${socketDirectory}/stale.marker`, "left by a killed owner\n");
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "leftover",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: "native",
          });
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:leftover",
            config,
          });

          yield* service.start;
          yield* service.ready;

          const endpoint = yield* database.endpoint;
          if (endpoint.kind !== "tcp") return yield* Effect.die("Expected a loopback endpoint");
          expect(yield* fs.exists(`${socketDirectory}/stale.marker`)).toBe(false);
          expect(yield* fs.exists(`${socketDirectory}/.s.PGSQL.${endpoint.port}`)).toBe(true);
          expect(yield* query(endpoint, config.databasePassword, "SELECT 1 AS ok")).toEqual([
            { ok: 1 },
          ]);
          yield* service.stop;
          expect(yield* fs.exists(socketDirectory)).toBe(false);
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
  );

  it.live(
    "persists SQL data across exact-session stop and reopen, isolates instances, and validates restart before stopping",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-database-" });
          const cacheRoot = artifactCacheRoot;
          const first = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "first",
            root,
            cacheRoot,
            runtime: "native",
          });
          const loggedConfig: PinnedDatabaseConfig = {
            ...config,
            settings: { log_statement: "all" },
          };
          const service = yield* makeStandaloneService(first.definition, {
            id: "database:first",
            config: loggedConfig,
          });
          const observed = yield* Ref.make("");
          const caughtUp = yield* Deferred.make<void>();
          yield* Stream.fromSubscription(yield* first.logs).pipe(
            Stream.runForEach(({ bytes }) =>
              Ref.updateAndGet(observed, (text) => text + new TextDecoder().decode(bytes)).pipe(
                Effect.flatMap((text) =>
                  text.includes("bootstrap-logs-settled")
                    ? Deferred.succeed(caughtUp, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* service.start;
          yield* service.ready;
          let firstEndpoint = yield* first.endpoint;
          expect(firstEndpoint.kind).toBe("tcp");
          yield* query(
            firstEndpoint,
            config.databasePassword,
            "CREATE EXTENSION IF NOT EXISTS pgsodium",
          );
          const derivation = "SELECT encode(pgsodium.derive_key(1), 'hex') AS key";
          const firstKey = yield* query(firstEndpoint, config.databasePassword, derivation);
          expect(firstKey).toEqual([{ key: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
          yield* query(
            firstEndpoint,
            config.databasePassword,
            "ALTER ROLE supabase_admin SET log_statement = 'all'",
          );
          yield* query(
            firstEndpoint,
            config.databasePassword,
            "ALTER ROLE supabase_admin SET log_min_duration_statement = 0",
          );
          yield* service.restart(loggedConfig);
          yield* service.ready;
          firstEndpoint = yield* first.endpoint;
          yield* query(firstEndpoint, config.databasePassword, "SELECT 'bootstrap-logs-settled'");
          yield* Deferred.await(caughtUp).pipe(Effect.timeout("5 seconds"));
          expect(yield* Ref.get(observed)).not.toContain(Redacted.value(config.databasePassword));
          expect(yield* Ref.get(observed)).not.toContain(Redacted.value(config.jwtSecret));
          yield* query(
            firstEndpoint,
            config.databasePassword,
            "CREATE TABLE IF NOT EXISTS phase_one (value text NOT NULL)",
          );
          yield* query(
            firstEndpoint,
            config.databasePassword,
            "INSERT INTO phase_one(value) VALUES ('persisted')",
          );

          yield* service
            .restart({ ...config, settings: { listen_addresses: "*" } })
            .pipe(Effect.flip);
          expect((yield* service.get).lifecycle).toBe("running");
          const mismatch = yield* service.restart({ ...config, pin: database15 }).pipe(Effect.flip);
          expect(mismatch.message).toContain(
            `initialized by stock PostgreSQL build ${selection.database.upstreamVersion}, but stock PostgreSQL build ${database15.upstreamVersion} was requested`,
          );
          expect((yield* service.get).lifecycle).toBe("running");
          yield* service.stop;
          yield* fs.remove(path.join(root, "first", ".supabase-database-ready.json"));
          const incomplete = yield* service
            .restart({ ...config, pin: database15 })
            .pipe(Effect.flip);
          expect(incomplete.message).toContain(
            `initialized by stock PostgreSQL build ${selection.database.upstreamVersion}, but stock PostgreSQL build ${database15.upstreamVersion} was requested`,
          );

          const reopened = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "first",
            root,
            cacheRoot,
            runtime: "native",
          });
          const reopenedService = yield* makeStandaloneService(reopened.definition, {
            id: "database:first-reopened",
            config,
          });
          yield* reopenedService.start;
          yield* reopenedService.ready;
          const reopenedEndpoint = yield* reopened.endpoint;
          expect(reopenedEndpoint.kind).toBe("tcp");
          expect(yield* query(reopenedEndpoint, config.databasePassword, derivation)).toEqual(
            firstKey,
          );
          const rows = yield* query(
            reopenedEndpoint,
            config.databasePassword,
            "SELECT value FROM phase_one",
          );
          expect(rows).toEqual([{ value: "persisted" }]);

          const secondRoot = path.join(root, "second-root");
          const second = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration",
            instanceId: "second",
            root: secondRoot,
            cacheRoot,
            runtime: "native",
          });
          const secondService = yield* makeStandaloneService(second.definition, {
            id: "database:second",
            config,
          });
          yield* secondService.start;
          yield* secondService.ready;
          const secondEndpoint = yield* second.endpoint;
          expect(secondEndpoint.kind).toBe("tcp");
          yield* query(
            secondEndpoint,
            config.databasePassword,
            "CREATE EXTENSION IF NOT EXISTS pgsodium",
          );
          expect(yield* query(secondEndpoint, config.databasePassword, derivation)).toEqual(
            firstKey,
          );
          expect(secondEndpoint.port).not.toBe(reopenedEndpoint.port);
          yield* query(
            secondEndpoint,
            config.databasePassword,
            "CREATE TABLE isolated (value text NOT NULL)",
          );

          yield* secondService.stop;
          yield* reopenedService.destroy;
          yield* secondService.destroy;
          expect(yield* fs.exists(path.join(root, "first"))).toBe(false);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
  );

  for (const [version, pin] of [
    ["15", database15],
    ["17", selection.database],
  ] as const)
    it.live(`PostgreSQL ${version} persists container data and reconciles credentials`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const databaseConfig: PinnedDatabaseConfig = { ...config, pin };
          const root = yield* makeDockerDatabaseRoot(
            "stack-database-container-",
            "stack-integration-container",
          );
          const cacheRoot = artifactCacheRoot;
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration-container",
            instanceId: "database",
            root,
            cacheRoot,
            runtime: testEngine,
            engineTarget,
          });
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:container",
            config: databaseConfig,
          });
          yield* service.start;
          yield* service.ready;
          const endpoint = yield* database.endpoint;
          expect(endpoint.kind).toBe("tcp");
          yield* query(
            endpoint,
            databaseConfig.databasePassword,
            "CREATE EXTENSION IF NOT EXISTS pgsodium",
          );
          const deriveKey = "SELECT encode(pgsodium.derive_key(1), 'hex') AS key";
          const originalKey = yield* query(endpoint, databaseConfig.databasePassword, deriveKey);
          const schemas = yield* query(
            endpoint,
            databaseConfig.databasePassword,
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ('_analytics', '_supavisor') ORDER BY schema_name",
            "_supabase",
          );
          expect(schemas).toEqual([{ schema_name: "_analytics" }, { schema_name: "_supavisor" }]);
          yield* query(
            endpoint,
            databaseConfig.databasePassword,
            "CREATE TABLE persisted (value text NOT NULL)",
          );
          yield* query(
            endpoint,
            databaseConfig.databasePassword,
            "INSERT INTO persisted(value) VALUES ('docker')",
          );
          const rotated = Redacted.make("supabase-rotated-password");
          yield* service.restart({
            ...databaseConfig,
            databasePassword: rotated,
            rootKey: Redacted.make("b".repeat(64)),
          });
          yield* service.ready;
          const rotatedEndpoint = yield* database.endpoint;
          expect(yield* query(rotatedEndpoint, rotated, deriveKey)).not.toEqual(originalKey);
          const persisted = yield* query(rotatedEndpoint, rotated, "SELECT value FROM persisted");
          expect(persisted).toEqual([{ value: "docker" }]);
          yield* service
            .restart({ ...databaseConfig, databasePassword: rotated, settings: { port: 9999 } })
            .pipe(Effect.flip);
          expect((yield* service.get).lifecycle).toBe("running");
          yield* service.stop;
          const reopened = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId: "stack-integration-container",
            instanceId: "database",
            root,
            cacheRoot,
            runtime: testEngine,
            engineTarget,
          });
          const replacementPassword = Redacted.make("reopened-target-password");
          const reopenedService = yield* makeStandaloneService(reopened.definition, {
            id: "database:reopened",
            config: { ...databaseConfig, databasePassword: replacementPassword },
          });
          yield* reopenedService.start;
          yield* reopenedService.ready;
          expect(yield* query(yield* reopened.endpoint, replacementPassword, deriveKey)).toEqual(
            originalKey,
          );
          expect(
            yield* query(
              yield* reopened.endpoint,
              replacementPassword,
              "SELECT value FROM persisted",
            ),
          ).toEqual([{ value: "docker" }]);
          yield* reopenedService.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
    );

  // The storage helper joins the compose project only with the Docker volume backend.
  describe.runIf(testEngine === "docker")("Docker volume storage", () => {
    it.live("groups the database and its storage helper under one compose project", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const stackId = "stack-compose-group";
          const root = yield* makeDockerDatabaseRoot("stack-database-group-", stackId);
          const database = yield* makeDatabase({
            claimNativePort: () => Effect.succeed(true),
            stackId,
            instanceId: "database",
            project: "my.app",
            root,
            cacheRoot: artifactCacheRoot,
            runtime: testEngine,
            engineTarget,
          });
          const service = yield* makeStandaloneService(database.definition, {
            id: "database:group",
            config,
          });
          yield* service.start;
          yield* service.ready;
          const listed = yield* runEngine([
            ...engineTarget.argv,
            "ps",
            "--filter",
            `label=com.supabase.stack-root=${path.resolve(root)}`,
            "--format",
            '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}',
          ]);
          const rows = listed.output
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => line.trim().split("|"));
          expect(rows.some(([name]) => name?.startsWith("supabase-db-helper-"))).toBe(true);
          expect(new Set(rows.map(([, project]) => project))).toEqual(
            new Set(["supabase-my-app-stack-compos"]),
          );
          expect(new Set(rows.map(([, , group]) => group))).toEqual(
            new Set(["database", "database-helper"]),
          );
          yield* service.destroy;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
        ),
      ),
    );
  });

  it.live("shuts PostgreSQL down fast while a client stays connected across stop", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const stackId = "stack-fast-shutdown";
        const root = yield* makeDockerDatabaseRoot("stack-database-shutdown-", stackId);
        const database = yield* makeDatabase({
          claimNativePort: () => Effect.succeed(true),
          stackId,
          instanceId: "database",
          root,
          cacheRoot: artifactCacheRoot,
          runtime: testEngine,
          engineTarget,
        });
        const service = yield* makeStandaloneService(database.definition, {
          id: "database:shutdown",
          config: { ...config, stopGraceSeconds: 30 },
        });
        yield* service.start;
        yield* service.ready;
        const endpoint = yield* database.endpoint;
        if (endpoint.kind !== "tcp") return yield* Effect.die("Expected a TCP endpoint");
        const listed = yield* runEngine([
          ...engineTarget.argv,
          "ps",
          "--filter",
          `label=com.supabase.stack-root=${path.resolve(root)}`,
          "--filter",
          "label=com.supabase.instance=database",
          "--format",
          "{{.Names}}",
        ]);
        // The shared volume helper carries the same stack-root/instance labels; exclude it by name.
        const containers = listed.output
          .split("\n")
          .map((name) => name.trim())
          .filter((name) => name.length > 0 && !name.startsWith("supabase-db-helper-"));
        expect(containers).toHaveLength(1);
        const container = containers.join("");
        const startedAt = yield* runEngine([
          ...engineTarget.argv,
          "inspect",
          "--format",
          "{{json .State.StartedAt}}",
          container,
        ]);

        const observed = yield* observeContainerStop(
          container,
          startedAt.output.trim().replaceAll('"', ""),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const services = yield* Layer.build(
              PgClient.layer({
                host: endpoint.host,
                port: endpoint.port,
                database: "postgres",
                username: "supabase_admin",
                password: config.databasePassword,
              }),
            );
            const connection = yield* Context.get(services, PgClient.PgClient).reserve;
            expect(yield* connection.executeUnprepared("SELECT 1 AS ok", [], undefined)).toEqual([
              { ok: 1 },
            ]);
            yield* service.stop;
          }),
        );

        expect(
          yield* Fiber.join(observed),
          "stop sends SIGINT and PostgreSQL exits cleanly",
        ).toEqual(cleanStopEvents);
        yield* service.destroy;
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );
});
