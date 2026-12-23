import { describe, expect, it } from "@effect/vitest";
import * as Platform from "../shared/runtime/platform.ts";
import { Effect, FileSystem, Path, Schema } from "effect";
import { runSupabaseEffect, withTempCliProject, withTempHome } from "../../tests/helpers/cli.ts";

describe("CLI feature routing", () => {
  it.live("keeps generated root help in sync with the full command tree", () =>
    withTempHome((home) =>
      withTempCliProject("supabase-main-routing-e2e-", (project) =>
        Effect.gen(function* () {
          const options = {
            cwd: project.dir,
            home: home.dir,
            env: {
              SUPABASE_EXPERIMENTAL_STACK_ENABLED: undefined,
              SUPABASE_EXPERIMENTAL_STACK: undefined,
              SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: undefined,
              SUPABASE_EXPERIMENTAL_COMPUTE: undefined,
              SUPABASE_EXPERIMENTAL_TRACES_ENABLED: undefined,
              SUPABASE_EXPERIMENTAL_TRACES: undefined,
              SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: undefined,
              SUPABASE_EXPERIMENTAL_WAREHOUSE: undefined,
              SUPABASE_WORKDIR: undefined,
            },
          };
          const full = yield* runSupabaseEffect(["--help", "--output-format", "text"], options);
          expect(full.exitCode).toBe(0);
          for (const args of [["--help"], ["-h"], []]) {
            const result = yield* runSupabaseEffect(args, options);
            expect(result).toMatchObject({ exitCode: 0, stdout: full.stdout, stderr: full.stderr });
          }

          const agent = { ...options, env: { ...options.env, CODEX_SANDBOX: "1" } };
          const json = yield* runSupabaseEffect(["--help", "--output-format", "json"], agent);
          const bare = yield* runSupabaseEffect([], agent);
          expect(json.exitCode).toBe(0);
          expect(bare).toMatchObject({ exitCode: 0, stdout: json.stdout, stderr: json.stderr });
          expect(JSON.parse(bare.stdout)).toMatchObject({ _tag: "Help" });

          const version = yield* runSupabaseEffect(["--version"], options);
          const fullVersion = yield* runSupabaseEffect(
            ["--version", "--output-format", "text"],
            options,
          );
          expect(fullVersion.exitCode).toBe(0);
          expect(version).toMatchObject({
            exitCode: 0,
            stdout: fullVersion.stdout,
            stderr: fullVersion.stderr,
          });

          const enabled = yield* runSupabaseEffect(["--help"], {
            ...options,
            env: { ...options.env, SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: "1" },
          });
          expect(enabled.exitCode).toBe(0);
          expect(enabled.stdout).toContain("Manage Supabase Compute (experimental)");
          expect(full.stdout).not.toContain("Manage Supabase Compute (experimental)");
        }),
      ),
    ),
  );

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
      config: "[experimental.compute]\nenabled = false\n",
      env: undefined,
      advice: (configPath: string) =>
        `Set [experimental.compute] enabled = true in ${configPath}, or set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1.`,
    },
    {
      name: "JSON project",
      configFile: "config.jsonc",
      config: "{}\n",
      env: undefined,
      advice: (configPath: string) =>
        `Set \`experimental.compute.enabled\` to \`true\` in ${configPath}, or set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1.`,
    },
    {
      name: "shell variable that turns it off over the config",
      configFile: "config.jsonc",
      config: '{ "experimental": { "compute": { "enabled": true } } }\n',
      env: "0",
      advice: () =>
        "SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=0 in your shell turns it off; set SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1 instead.",
    },
  ];

  for (const { name, configFile, config, env, advice } of computeHintCases) {
    it.live(`names the compute opt-in for a ${name}`, () =>
      withTempHome((home) =>
        withTempCliProject("supabase-main-routing-e2e-", (project) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fs.makeDirectory(path.join(project.dir, "supabase"), { recursive: true });
            yield* fs.writeFileString(path.join(project.dir, "supabase", configFile), config);
            // The CLI resolves symlinks in its working directory (macOS /var is /private/var).
            const configPath = path.join(yield* fs.realPath(project.dir), "supabase", configFile);

            const result = yield* runSupabaseEffect(["compute", "--help"], {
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
              `\`compute\` is experimental and not enabled. ${advice(configPath)}`,
            );
          }),
        ),
      ).pipe(Effect.provide(Platform.layer)),
    );
  }
});
