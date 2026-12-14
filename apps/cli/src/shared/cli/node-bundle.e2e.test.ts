// Drives the Node bundle (`dist-node/main.js`) under `node`. Nothing else runs it, so this covers
// its startup, the libpg-query wasm loaded beside it, and the stack owner process it re-spawns
// through the dispatch marker. It also runs `src/main.ts` directly under `node`, which only
// loads when every runtime module is erasable TypeScript.
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Schema } from "effect";
import { describe, expect, test } from "vitest";
import {
  makeTempHome,
  requireCliSuccess,
  runSupabaseEffect,
  type RunResult,
} from "../../../tests/helpers/cli.ts";

const COMMAND_TIMEOUT_MS = 3 * 60_000;
const TEST_TIMEOUT_MS = 8 * 60_000;

const config = `project_id = "node-bundle-smoke"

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

const bundle = (args: ReadonlyArray<string>, options?: { cwd?: string; home?: string }) =>
  runSupabaseEffect([...args], {
    nodeBundle: true,
    exitTimeoutMs: COMMAND_TIMEOUT_MS,
    ...options,
  });

const source = (args: ReadonlyArray<string>) =>
  runSupabaseEffect([...args], { nodeSource: true, exitTimeoutMs: COMMAND_TIMEOUT_MS });

const succeeded = (result: RunResult, command: string) =>
  Effect.sync(() => {
    requireCliSuccess(result, command);
    return result;
  });

describe("node source (e2e)", () => {
  test(
    "loads from TypeScript source and matches the bundle's help",
    { timeout: COMMAND_TIMEOUT_MS },
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const version = yield* succeeded(yield* source(["--version"]), "--version");
          expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

          const help = yield* succeeded(yield* source(["--help"]), "--help");
          expect(help.stdout).toContain("USAGE");
          const bundled = yield* succeeded(yield* bundle(["--help"]), "bundle --help");
          expect(help.stdout).toBe(bundled.stdout);

          const skill = yield* succeeded(yield* source(["skill", "display"]), "skill display");
          expect(skill.stdout).toContain("# Supabase CLI: agent overview");
        }),
      ),
  );
});

describe("node bundle (e2e)", () => {
  test("prints its version and help", { timeout: COMMAND_TIMEOUT_MS }, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const version = yield* succeeded(yield* bundle(["--version"]), "--version");
        expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

        const help = yield* succeeded(yield* bundle(["--help"]), "--help");
        expect(help.stdout).toContain("USAGE");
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
              directory: "/tmp",
              prefix: "supabase-node-bundle-",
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
                bundle(["stack", "destroy", "--stack", id, "--yes"], options).pipe(
                  Effect.flatMap((result) => succeeded(result, `stack destroy ${id}`)),
                ),
              );
            });

            yield* Effect.gen(function* () {
              const started = yield* succeeded(
                yield* bundle(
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
                yield* bundle(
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
                yield* bundle(
                  [
                    "db",
                    "schema",
                    "declarative",
                    "sync",
                    "--no-apply",
                    "--name",
                    "node_bundle_smoke",
                    "--schema",
                    "public",
                  ],
                  options,
                ),
                "db schema declarative sync",
              );
              const migrationsDir = path.join(projectDir, "supabase", "migrations");
              const [migration] = yield* fs.readDirectory(migrationsDir);
              expect(migration).toMatch(/_node_bundle_smoke\.sql$/u);
              expect(yield* fs.readFileString(path.join(migrationsDir, migration ?? ""))).toContain(
                'CREATE TABLE "public"."smoke"',
              );
            }).pipe(Effect.ensuring(Effect.orDie(destroyOwnedStacks)));
          }),
        ).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
