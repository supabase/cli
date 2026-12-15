import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { FetchHttpClient } from "effect/http";

import { CommandPlatformApiFactory } from "../auth/command-platform-api-factory.service.ts";
import { dbConnectionLayer } from "./db-connection.sql-pg.layer.ts";
import { DbConnection } from "./db-connection.service.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { stackCatalogSetupLayer } from "./stack-catalog-setup.ts";
import { stackEnsurePostgresOnlyStarted } from "./stack-local-database.ts";
import { StackApi, stackApiLayer, stackTargetResolverLayer } from "./stack-target.ts";
import {
  mockCommandSettings,
  mockTelemetryStateTracked,
} from "../../tests/helpers/command-mocks.ts";
import { mockOutput, mockTty } from "../../tests/helpers/mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { stdinLayer } from "../shared/runtime/stdin.layer.ts";
import { runtimeInfoLayer } from "../shared/runtime/runtime-info.layer.ts";
import { DebugFlag, ExperimentalFlag, YesFlag } from "./global-flags.ts";
import { destroyTestStacks } from "../../tests/helpers/stack-cleanup.ts";
import { configValuesLayer } from "../../tests/helpers/config-values-layer.ts";

const baseConfig = `
project_id = "stack-local-database-preload"

[api]
enabled = false

[auth]
enabled = false

[realtime]
enabled = false

[storage]
enabled = false

[edge_runtime]
enabled = false

[studio]
enabled = false

[analytics]
enabled = false

[db.pooler]
enabled = false

[local_smtp]
enabled = false
`;

const configWith = (options: { exclude?: ReadonlyArray<string>; webhooks?: boolean }) =>
  `${baseConfig}
[local.services.database]
exclude_preload_libraries = [${(options.exclude ?? []).map((name) => `"${name}"`).join(", ")}]
${options.webhooks === true ? "\n[experimental.webhooks]\nenabled = true\n" : ""}`;

const makeLayers = (root: string) => {
  const settings = mockCommandSettings({ workdir: root, supabaseHome: root });
  const liveStackApi = stackApiLayer.pipe(Layer.provide(NodeServices.layer));
  const resolver = stackTargetResolverLayer.pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, settings, liveStackApi)),
  );
  const output = mockOutput();
  const telemetry = mockTelemetryStateTracked();
  const tty = mockTty({ stdinIsTty: false, stdoutIsTty: false });
  return {
    output,
    layer: Layer.mergeAll(
      configValuesLayer(),
      FetchHttpClient.layer,
      runtimeInfoLayer,
      settings,
      liveStackApi,
      resolver,
      output.layer,
      telemetry.layer,
      stackCatalogSetupLayer,
      dbConnectionLayer,
      Layer.succeed(ExperimentalFlag, false),
      Layer.succeed(DebugFlag, false),
      Layer.succeed(YesFlag, false),
      Layer.succeed(CliArgs, { args: ["db", "start"] }),
      Layer.succeed(CommandPlatformApiFactory, { make: Effect.die("unused") }),
      stdinLayer.pipe(Layer.provide(tty)),
      tty,
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  };
};

describe("db start preload settings on the native stack backend", () => {
  it.live(
    "rebinds a stopped database, keeps a running one, stops on the guard, and refuses webhooks without pg_net",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-local-database-" });
        yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
        const writeConfig = (options: Parameters<typeof configWith>[0]) =>
          fs.writeFileString(path.join(root, "supabase", "config.toml"), configWith(options));
        const fixture = makeLayers(root);
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const api = yield* StackApi;
            const db = yield* DbConnection;
            const databaseOf = Effect.gen(function* () {
              const [definition] = yield* api.discover({ stateRoot: path.join(root, "stacks") });
              if (definition === undefined) return yield* Effect.die("stack missing");
              const stack = yield* api.open({
                id: definition.definition.id,
                stateRoot: path.join(root, "stacks"),
                cacheRoot: path.join(root, "cache", "stack"),
              });
              const instance = (yield* stack.services.list).find(
                ({ service }) => service === "database",
              );
              if (instance === undefined || instance.service !== "database")
                return yield* Effect.die("database missing");
              return { stackId: stack.id, instance };
            });
            const sql = (statement: string) =>
              Effect.gen(function* () {
                const { instance } = yield* databaseOf;
                const url = (yield* instance.credentials({ from: "host" })).databaseUrl ?? "";
                const connection = yield* parseConnectionString(url);
                if (connection === undefined) return yield* Effect.die("database URL invalid");
                const session = yield* db.connect(connection, {
                  isLocal: true,
                  dnsResolver: "native",
                });
                return yield* session.query(statement);
              }).pipe(Effect.scoped);
            const preload = sql("SHOW shared_preload_libraries").pipe(
              Effect.map((rows) => String(rows[0]?.["shared_preload_libraries"])),
            );
            // The config service memoizes a resolved config, so each start reads a fresh one.
            const ensure = (options?: { readonly createSelected?: boolean }) =>
              stackEnsurePostgresOnlyStarted(options).pipe(Effect.provide(configValuesLayer()));
            const stopDatabase = Effect.gen(function* () {
              const { instance } = yield* databaseOf;
              yield* instance.stop;
            });

            // Rebind after a preload change: the instance and its data stay.
            yield* writeConfig({});
            expect((yield* ensure({ createSelected: true })).status).toBe("started");
            expect(yield* preload).toContain("pg_cron");
            const first = yield* databaseOf;
            yield* stopDatabase;
            yield* writeConfig({ exclude: ["pg_cron"] });
            expect((yield* ensure()).status).toBe("started");
            expect(yield* preload).not.toContain("pg_cron");
            expect((yield* databaseOf).instance.id).toBe(first.instance.id);

            // A running database keeps its preload list and points at the stop command.
            yield* writeConfig({ exclude: ["pg_cron", "pg_tle"] });
            expect((yield* ensure()).status).toBe("already-running");
            expect(yield* preload).not.toContain("pg_cron");
            expect(
              fixture.output.messages.some(
                ({ type, message }) =>
                  type === "info" &&
                  message.includes(`supabase stack stop --stack ${first.stackId}`),
              ),
            ).toBe(true);

            // The guard stops a database whose installed extension lost its library.
            yield* stopDatabase;
            yield* writeConfig({});
            yield* ensure();
            yield* sql("CREATE EXTENSION pg_cron");
            yield* stopDatabase;
            yield* writeConfig({ exclude: ["pg_cron"] });
            const guarded = yield* Effect.flip(ensure());
            expect(guarded.message).toContain("are installed but their libraries are excluded");
            expect((yield* (yield* databaseOf).instance.status).lifecycle).toBe("stopped");

            yield* writeConfig({ exclude: ["pg_net"], webhooks: true });
            expect((yield* Effect.flip(ensure())).message).toContain(
              "Database webhooks need pg_net; remove pg_net",
            );

            // Webhooks against a running database that never loaded pg_net.
            yield* writeConfig({ exclude: ["pg_net"] });
            yield* ensure();
            expect(yield* preload).not.toContain("pg_net");
            yield* writeConfig({ webhooks: true });
            const webhooks = yield* Effect.flip(ensure());
            expect(webhooks.message).toContain(
              "Database webhooks need pg_net, which the running database did not load",
            );
          }),
          Effect.gen(function* () {
            const api = yield* StackApi;
            yield* destroyTestStacks(
              api,
              path.join(root, "stacks"),
              path.join(root, "cache", "stack"),
            );
          }),
        ).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    { timeout: 300_000 },
  );

  it.live(
    "launches the owner on the configured listen address, which lives only as long as that owner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-local-database-listen-" });
        yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
        const writeConfig = (listenAddress?: "127.0.0.1" | "0.0.0.0") =>
          fs.writeFileString(
            path.join(root, "supabase", "config.toml"),
            `${baseConfig}${listenAddress === undefined ? "" : `\n[local]\nlisten_address = "${listenAddress}"\n`}`,
          );
        const fixture = makeLayers(root);
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const api = yield* StackApi;
            const stateRoot = path.join(root, "stacks");
            const open = Effect.gen(function* () {
              const [definition] = yield* api.discover({ stateRoot });
              if (definition === undefined) return yield* Effect.die("stack missing");
              return yield* api.open({
                id: definition.definition.id,
                stateRoot,
                cacheRoot: path.join(root, "cache", "stack"),
              });
            });
            const listening = open.pipe(
              Effect.flatMap((stack) => stack.listenAddress.get),
              Effect.scoped,
            );
            const stopOwner = open.pipe(
              Effect.flatMap((stack) => stack.stop),
              Effect.scoped,
            );
            // The config service memoizes a resolved config, so each start reads a fresh one.
            const ensure = (options?: {
              readonly createSelected?: boolean;
              readonly adoptRunningOwner?: boolean;
            }) =>
              stackEnsurePostgresOnlyStarted(options).pipe(
                Effect.provide(configValuesLayer()),
                Effect.scoped,
              );

            // A new stack picks Docker when it answers, so register the native one up front.
            yield* api
              .create({
                projectRoot: root,
                stateRoot,
                cacheRoot: path.join(root, "cache", "stack"),
                runtime: "native",
              })
              .pipe(Effect.scoped);
            yield* writeConfig("0.0.0.0");
            const wide = yield* ensure();
            expect(wide.warning).toContain("0.0.0.0");
            expect(yield* listening).toBe("0.0.0.0");

            // The running owner keeps its address: dropping the setting cannot narrow it.
            yield* writeConfig();
            expect((yield* Effect.flip(ensure())).message).toContain(
              "The stack is running and listening on 0.0.0.0; stop it before starting it on 127.0.0.1",
            );
            yield* writeConfig("0.0.0.0");
            const again = yield* ensure();
            expect(again.status).toBe("already-running");
            expect(again.warning).toContain("0.0.0.0");

            // A command that only needs the database up adopts the running owner as it is.
            yield* writeConfig();
            const adopted = yield* ensure({ adoptRunningOwner: true });
            expect(adopted.status).toBe("already-running");
            expect(adopted.warning).toContain("0.0.0.0");
            expect(yield* listening).toBe("0.0.0.0");

            // Nothing is saved: once the owner stops, a start without the setting binds loopback.
            yield* stopOwner;
            yield* writeConfig();
            const narrow = yield* ensure();
            expect(narrow.status).toBe("started");
            expect(narrow.warning).toBeUndefined();
            expect(yield* listening).toBe("127.0.0.1");
          }),
          Effect.gen(function* () {
            const api = yield* StackApi;
            yield* destroyTestStacks(
              api,
              path.join(root, "stacks"),
              path.join(root, "cache", "stack"),
            );
          }),
        ).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    { timeout: 300_000 },
  );
});
