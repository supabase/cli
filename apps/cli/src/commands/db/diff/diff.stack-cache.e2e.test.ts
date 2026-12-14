import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { create as createStack, discover as discoverStacks } from "@supabase/stack/effect";
import { runSupabaseEffect } from "../../../../tests/helpers/cli.ts";
import { destroyTestStack } from "../../../../tests/helpers/stack-cleanup.ts";
import { stackArtifactCacheRoot } from "../../../../tests/helpers/stack-artifacts.ts";
import { selection } from "../../../../tests/helpers/pins.ts";

const COMMAND_TIMEOUT_MS = 8 * 60_000;
const TEST_TIMEOUT_MS = COMMAND_TIMEOUT_MS * 4 + 2 * 60_000;
const nativeSupported =
  (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) ||
  (process.platform === "darwin" && process.arch === "arm64");

const config = `project_id = "db-diff-stack-cache-e2e"

[experimental.stack]
enabled = true

[db]
major_version = 17

[auth]
enabled = false

[storage]
enabled = false

[realtime]
enabled = false
`;

const composeStack = Effect.fn("DbDiffStackCacheE2e.composeStack")(function* (
  root: string,
  home: string,
  runtime: "native" | "docker",
) {
  const stack = yield* createStack({
    projectRoot: root,
    stateRoot: `${home}/stacks`,
    cacheRoot: `${home}/cache/stack`,
    runtime,
  });
  yield* Effect.addFinalizer(() => destroyTestStack(stack));
  const [database] = yield* stack.composition.supabase([
    {
      service: "database",
      pin: selection.database,
      config: {
        databasePassword: Redacted.make("postgres"),
        jwtSecret: Redacted.make("db-diff-stack-cache-e2e-jwt-secret-with-32-chars"),
        jwtExpiry: 3600,
      },
      endpoints: { sql: { port: "auto" } },
    },
  ]);
  if (database === undefined) return yield* Effect.die("database composition missing");
  yield* stack.composition.start;
  return stack;
});

const command = (args: ReadonlyArray<string>, cwd: string, home: string) =>
  runSupabaseEffect([...args], {
    cwd,
    home,
    env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1", SUPABASE_SHADOW_CACHE: undefined },
    exitTimeoutMs: COMMAND_TIMEOUT_MS,
  });

const assertSuccess = (
  result: { exitCode: number; stdout: string; stderr: string },
  name: string,
) => {
  expect(result.exitCode, `${name}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
};

describe("supabase db diff (stack shadow baseline cache)", () => {
  for (const runtime of ["native", "docker"] as const) {
    if (runtime === "native" && !nativeSupported) continue;

    it.live(
      `reuses a ${runtime} baseline while replaying changed project migrations`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* fs.makeTempDirectoryScoped({
            prefix: `db-diff-cache-${runtime}-`,
          });
          const home = yield* fs.makeTempDirectoryScoped({
            prefix: `db-diff-cache-home-${runtime}-`,
          });
          yield* fs.makeDirectory(stackArtifactCacheRoot, { recursive: true });
          yield* fs.makeDirectory(path.join(home, "cache"), { recursive: true });
          yield* fs.symlink(stackArtifactCacheRoot, path.join(home, "cache", "stack"));

          const supabase = path.join(project, "supabase");
          const migrations = path.join(supabase, "migrations");
          yield* fs.makeDirectory(migrations, { recursive: true });
          yield* fs.writeFileString(path.join(supabase, "config.toml"), config);
          const migrationPath = path.join(migrations, "20260921000000_cache_story.sql");
          yield* fs.writeFileString(
            migrationPath,
            "create table public.stack_cache_first (value text primary key);\n",
          );

          const stack = yield* composeStack(project, home, runtime);

          const first = yield* command(
            ["db", "diff", "--from", "migrations", "--to", "local", "--use-pg-delta"],
            project,
            home,
          );
          assertSuccess(first, `${runtime} cold db diff`);
          expect(first.stdout).toMatch(/stack_cache_first/iu);

          yield* fs.writeFileString(
            migrationPath,
            "create table public.stack_cache_second (value text primary key);\n",
          );
          const second = yield* command(
            ["db", "diff", "--from", "migrations", "--to", "local", "--use-pg-delta"],
            project,
            home,
          );
          assertSuccess(second, `${runtime} warm db diff`);
          expect(second.stderr).not.toMatch(/baseline (?:unusable|not cached)/iu);
          expect(second.stdout).toMatch(/stack_cache_second/iu);
          expect(second.stdout).not.toMatch(/stack_cache_first/iu);

          const registered = yield* discoverStacks({ stateRoot: path.join(home, "stacks") });
          expect(registered.map(({ definition }) => definition.id)).toEqual([stack.id]);
        }).pipe(
          Effect.scoped,
          Effect.provide([
            Layer.merge(NodeServices.layer, NodeCrypto.layer),
            FetchHttpClient.layer,
          ]),
        ),
      { timeout: TEST_TIMEOUT_MS },
    );
  }
});
