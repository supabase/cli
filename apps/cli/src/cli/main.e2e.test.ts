import { describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, Schema } from "effect";
import { runSupabaseEffect, withTempCliProject, withTempHome } from "../../tests/helpers/cli.ts";

describe("CLI feature routing", () => {
  it.live("reports invalid stack feature configuration during completion", () =>
    withTempHome((home) =>
      withTempCliProject("supabase-main-routing-e2e-", (project) =>
        Effect.gen(function* () {
          const result = yield* runSupabaseEffect(["__complete", "start", "--"], {
            cwd: project.dir,
            home: home.dir,
            env: {
              SUPABASE_EXPERIMENTAL_STACK_ENABLED: "yes",
              SUPABASE_WORKDIR: undefined,
            },
          });

          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(
            'Invalid SUPABASE_EXPERIMENTAL_STACK_ENABLED="yes" (sets experimental.stack.enabled): expected true or false.',
          );
        }),
      ),
    ),
  );

  it.live("names the stack opt-in when the legacy backend rejects a stack-only flag", () =>
    withTempHome((home) =>
      withTempCliProject("supabase-main-routing-e2e-", (project) =>
        Effect.gen(function* () {
          const options = {
            cwd: project.dir,
            home: home.dir,
            env: {
              SUPABASE_EXPERIMENTAL_STACK_ENABLED: undefined,
              SUPABASE_EXPERIMENTAL_STACK: undefined,
              SUPABASE_WORKDIR: undefined,
            },
          };
          const hint =
            "Hint: --runtime needs the stack backend. Run `supabase init` and set `experimental.stack.enabled` to `true` in supabase/config.jsonc, or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.";

          const text = yield* runSupabaseEffect(["start", "--runtime", "native"], options);
          expect(text.exitCode).toBe(1);
          expect(text.stderr).toContain("Unrecognized flag: --runtime");
          expect(text.stderr).toContain(hint);

          const json = yield* runSupabaseEffect(
            ["start", "--runtime", "native", "--output-format", "json"],
            options,
          );
          expect(json.exitCode).toBe(1);
          const envelope = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
            json.stdout,
          );
          expect(envelope).toMatchObject({
            _tag: "Error",
            error: { code: "UnrecognizedOption", message: expect.stringContaining(hint) },
          });
        }),
      ),
    ),
  );

  const computeHintCases = [
    {
      name: "TOML project",
      configFile: "config.toml",
      env: undefined,
      advice:
        "Set [experimental.compute] enabled = true in supabase/config.toml, or set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1.",
    },
    {
      name: "JSON project",
      configFile: "config.jsonc",
      env: undefined,
      advice:
        "Set `experimental.compute.enabled` to `true` in supabase/config.jsonc, or set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1.",
    },
    {
      name: "shell variable that turns it off",
      configFile: "config.jsonc",
      env: "0",
      advice:
        "SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=0 in your shell turns it off; unset it or set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1.",
    },
  ];

  for (const { name, configFile, env, advice } of computeHintCases) {
    it.live(`names the compute opt-in for a ${name}`, () =>
      withTempHome((home) =>
        withTempCliProject("supabase-main-routing-e2e-", (project) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fs.makeDirectory(path.join(project.dir, "supabase"), { recursive: true });
            yield* fs.writeFileString(path.join(project.dir, "supabase", configFile), "{}\n");

            const result = yield* runSupabaseEffect(["compute", "deploy", "foo"], {
              cwd: project.dir,
              home: home.dir,
              env: {
                SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: env,
                SUPABASE_EXPERIMENTAL_COMPUTE: undefined,
                SUPABASE_WORKDIR: undefined,
              },
            });

            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain(
              `\`compute\` is experimental and not enabled. ${advice}`,
            );
          }),
        ),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  }
});
