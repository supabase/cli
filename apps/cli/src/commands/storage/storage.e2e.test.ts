import { describe, expect, it } from "@effect/vitest";
import * as Platform from "../../shared/runtime/platform.ts";
import { Effect, FileSystem, Path } from "effect";

import { runSupabaseEffect } from "../../../tests/helpers/cli.ts";

const E2E_TIMEOUT_MS = 30_000;

const withStorageProject = <A, E, R>(
  prefix: string,
  use: (projectDir: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectDir = yield* fs.makeTempDirectoryScoped({ prefix });
    yield* fs.makeDirectory(path.join(projectDir, "supabase"), { recursive: true });
    yield* fs.writeFileString(
      path.join(projectDir, "supabase", "config.toml"),
      'project_id = "test"\n',
    );
    return yield* use(projectDir);
  }).pipe(Effect.scoped, Effect.provide(Platform.layer));

/**
 * Golden-path e2e for `storage`: the compiled binary and `--remote` target selection. Object
 * list/copy/move/remove behavior is covered by the integration and unit suites, which don't
 * need a live local stack.
 */
describe("supabase storage", () => {
  it.live(
    "lists the four subcommands in --help",
    () =>
      withStorageProject("supabase-storage-e2e-help-", (projectDir) =>
        Effect.gen(function* () {
          const { exitCode, stdout } = yield* runSupabaseEffect(["storage", "--help"], {
            cwd: projectDir,
          });
          expect(exitCode).toBe(0);
          for (const sub of ["ls", "cp", "mv", "rm"]) {
            expect(stdout).toContain(sub);
          }
        }),
      ),
    E2E_TIMEOUT_MS,
  );

  it.live.each([
    { leaf: "ls", args: ["ss:///bucket"] },
    { leaf: "cp", args: ["ss:///bucket/a", "ss:///bucket/b"] },
    { leaf: "mv", args: ["ss:///bucket/a", "ss:///bucket/b"] },
    { leaf: "rm", args: ["ss:///bucket/a"] },
  ])(
    "$leaf handles help and parser errors before checking experimental access",
    ({ leaf, args }) =>
      withStorageProject("supabase-storage-e2e-parse-", (projectDir) =>
        Effect.gen(function* () {
          const help = yield* runSupabaseEffect(["storage", leaf, "--help"], {
            cwd: projectDir,
            env: { SUPABASE_EXPERIMENTAL: undefined },
          });
          expect(help.exitCode).toBe(0);
          expect(help.stdout).toContain(`supabase storage ${leaf}`);
          expect(help.stderr).toBe("");

          const bad = yield* runSupabaseEffect(["storage", leaf, ...args, "--not-a-storage-flag"], {
            cwd: projectDir,
            env: { SUPABASE_EXPERIMENTAL: undefined },
          });
          expect(bad.exitCode).toBe(1);
          const output = `${bad.stdout}${bad.stderr}`;
          expect(output).toContain("Unrecognized flag: --not-a-storage-flag");
          expect(output).not.toContain("must set the --experimental flag");
        }),
      ),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "rejects passing both --local and --remote",
    () =>
      withStorageProject("supabase-storage-e2e-mutex-", (projectDir) =>
        Effect.gen(function* () {
          // The experimental gate runs before the target check, so --experimental must be
          // set here to reach the target check at all.
          const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
            ["storage", "ls", "ss:///", "--experimental", "--local", "--remote"],
            { cwd: projectDir },
          );
          expect(exitCode).toBe(1);
          expect(`${stdout}${stderr}`).toContain(
            "Only one of --remote, --linked and --local can be set; got --remote and --local.",
          );
        }),
      ),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "rejects storage subcommands without --experimental",
    () =>
      withStorageProject("supabase-storage-e2e-gate-", (projectDir) =>
        Effect.gen(function* () {
          const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
            ["storage", "ls", "ss:///"],
            { cwd: projectDir, env: { SUPABASE_EXPERIMENTAL: undefined } },
          );
          expect(exitCode).toBe(1);
          expect(`${stdout}${stderr}`).toContain(
            "must set the --experimental flag to run this command",
          );
        }),
      ),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "accepts --remote after the subcommand token",
    () =>
      withStorageProject("supabase-storage-e2e-remote-", (projectDir) =>
        Effect.gen(function* () {
          const { stdout, stderr } = yield* runSupabaseEffect(
            ["storage", "ls", "ss:///", "--experimental", "--remote"],
            { cwd: projectDir },
          );
          const combined = `${stdout}${stderr}`;
          expect(combined).not.toContain("Unrecognized flag");
          expect(combined).not.toContain("must set the --experimental flag");
        }),
      ),
    E2E_TIMEOUT_MS,
  );
});
