// Runs the CLI from TypeScript source under `node`, which only loads when every runtime module is
// erasable TypeScript. The shipped binary never executes on Node, so this covers startup, the
// stack owner process re-spawned through the source entrypoint, and the libpg-query wasm parser.
import { NodeServices } from "@effect/platform-node";
import { tmpdir } from "node:os";
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, test } from "vitest";
import {
  makeTempHome,
  requireCliSuccess,
  runSupabaseEffect,
  type RunResult,
} from "../../../tests/helpers/cli.ts";
import { withoutBunNodeShim } from "../../../tests/helpers/node-path.ts";

const COMMAND_TIMEOUT_MS = 3 * 60_000;
const TEST_TIMEOUT_MS = 8 * 60_000;

const config = `project_id = "node-source-smoke"

[experimental]
stack = true
`;

// Postgres alone: the owner process and the shadow database `declarative sync` plans against.
const optionalServices = [
  "rest",
  "auth",
  "realtime",
  "storage",
  "functions",
  "studio",
  "mail",
  "analytics",
  "pooler",
] as const;

const StartResult = Schema.fromJsonString(Schema.Struct({ id: Schema.String }));
const StackStatus = Schema.fromJsonString(
  Schema.Struct({ owner: Schema.String, lifecycle: Schema.NullOr(Schema.String) }),
);

const source = (args: ReadonlyArray<string>, options?: { cwd?: string; home?: string }) =>
  runSupabaseEffect([...args], { nodeSource: true, exitTimeoutMs: COMMAND_TIMEOUT_MS, ...options });

const succeeded = (result: RunResult, command: string) =>
  Effect.sync(() => {
    requireCliSuccess(result, command);
    return result;
  });

describe("node source (e2e)", () => {
  // The suite runs under `bun --bun`, whose `node` shim would run every command here on Bun.
  test("runs its commands on Node rather than Bun", { timeout: COMMAND_TIMEOUT_MS }, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const runtime = yield* spawner.string(
          ChildProcess.make("node", ["-p", "process.versions.bun === undefined ? 'node' : 'bun'"], {
            env: { PATH: withoutBunNodeShim(yield* Config.String("PATH")) },
            extendEnv: false,
          }),
        );
        expect(runtime.trim()).toBe("node");
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  test("prints its version and help", { timeout: COMMAND_TIMEOUT_MS }, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const version = yield* succeeded(yield* source(["--version"]), "--version");
        expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

        const help = yield* succeeded(yield* source(["--help"]), "--help");
        expect(help.stdout).toContain("USAGE");
      }),
    ),
  );

  // Node, unlike Bun, raises a write to a closed pipe as a stream error that exits the process.
  test(
    "finishes with exit 0 once a `--debug` write met a closed stderr",
    { timeout: COMMAND_TIMEOUT_MS },
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const result = yield* runSupabaseEffect(
            ["--debug", "gen", "signing-key", "--algorithm", "ES256"],
            { nodeSource: true, closeStream: "stderr", exitTimeoutMs: COMMAND_TIMEOUT_MS },
          );
          expect(result.timedOutAfterMs).toBeUndefined();
          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('"alg":"ES256"');
        }),
      ),
  );

  test(
    "starts a stack through its re-spawned owner and plans a declarative schema with the wasm parser",
    { timeout: TEST_TIMEOUT_MS },
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const home = yield* makeTempHome;
            const projectDir = yield* fs.makeTempDirectoryScoped({
              directory: process.platform === "win32" ? tmpdir() : "/tmp",
              prefix: "supabase-node-source-",
            });
            yield* fs.makeDirectory(path.join(projectDir, "supabase", "schemas"), {
              recursive: true,
            });
            yield* fs.writeFileString(path.join(projectDir, "supabase", "config.toml"), config);
            yield* fs.writeFileString(
              path.join(projectDir, "supabase", "schemas", "smoke.sql"),
              "create table public.smoke (id int primary key);\n",
            );
            const options = { cwd: projectDir, home: home.dir };

            /* The home is private to this test, so every stack in it is owned by this test. */
            const destroyOwnedStacks = Effect.gen(function* () {
              const stacksDir = path.join(home.dir, "stacks");
              const entries = (yield* fs.exists(stacksDir))
                ? yield* fs.readDirectory(stacksDir)
                : [];
              // Besides stack directories it holds registry files, and removed stacks leave no state.
              const ids = yield* Effect.filter(
                entries.filter((entry) => /^[0-9a-f]{64}$/u.test(entry)),
                (id) => fs.exists(path.join(stacksDir, id, "state.json")),
              );
              yield* Effect.forEach(ids, (id) =>
                source(["stack", "destroy", "--stack", id, "--yes"], options).pipe(
                  Effect.flatMap((result) => succeeded(result, `stack destroy ${id}`)),
                ),
              );
            });

            yield* Effect.gen(function* () {
              const started = yield* succeeded(
                yield* source(
                  [
                    "stack",
                    "start",
                    "--runtime",
                    "docker",
                    ...optionalServices.flatMap((service) => ["--exclude", service]),
                    "--eager",
                    "--output-format",
                    "json",
                  ],
                  options,
                ),
                "stack start",
              );
              const { id } = yield* Schema.decodeEffect(StartResult)(started.stdout.trim());

              const status = yield* succeeded(
                yield* source(
                  ["stack", "status", "--stack", id, "--output-format", "json"],
                  options,
                ),
                "stack status",
              );
              expect(yield* Schema.decodeEffect(StackStatus)(status.stdout.trim())).toMatchObject({
                owner: "reachable",
                lifecycle: "running",
              });

              yield* succeeded(
                yield* source(
                  [
                    "db",
                    "schema",
                    "declarative",
                    "sync",
                    "--no-apply",
                    "--name",
                    "node_source_smoke",
                    "--schema",
                    "public",
                  ],
                  options,
                ),
                "db schema declarative sync",
              );
              const migrationsDir = path.join(projectDir, "supabase", "migrations");
              const [migration] = yield* fs.readDirectory(migrationsDir);
              expect(migration).toMatch(/_node_source_smoke\.sql$/u);
              expect(yield* fs.readFileString(path.join(migrationsDir, migration ?? ""))).toContain(
                'CREATE TABLE "public"."smoke"',
              );
            }).pipe(Effect.ensuring(Effect.orDie(destroyOwnedStacks)));
          }),
        ).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
