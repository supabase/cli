import { BunCrypto, BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Path, Stdio } from "effect";

import {
  mockCommandSettings,
  mockLinkedProjectCacheLayer,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withConfigEnv,
} from "../../../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockStdin,
  mockTty,
} from "../../../../tests/helpers/mocks.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import { CliConfigValueError } from "../../../config/cli-config.errors.ts";
import { configValuesLayer } from "../../../../tests/helpers/config-values-layer.ts";
import {
  FunctionsNewFileExistsError,
  FunctionsNewInvalidSlugError,
  FunctionsNewWorkdirError,
  FunctionsNewWriteError,
} from "./new.errors.ts";
import { newExecution, type FunctionsNewFlags } from "./new.command.ts";
import { FUNCTIONS_NEW_DENO_JSON, FUNCTIONS_NEW_NPMRC } from "./new.templates.ts";

const functionsNew = (flags: FunctionsNewFlags) =>
  CommandExecutor.use((executor) =>
    executor.run({ ...newExecution, owner: "executor" }, flags, Layer.empty),
  );

const tempRoot = useTempWorkdir("supabase-functions-new-int-");

interface SetupOptions {
  readonly format?: "text" | "json" | "stream-json";
  readonly stdinIsTty?: boolean;
  readonly stdoutIsTty?: boolean;
  readonly yes?: boolean;
  readonly promptConfirmResponses?: ReadonlyArray<boolean>;
  /** Piped stdin lines consumed by the non-TTY IDE-settings confirm reads. */
  readonly stdinInput?: string;
  /** cliSettings.workdir override; defaults to the temp project root. */
  readonly workdir?: string;
  /** cliSettings.explicitWorkdir override — true iff --workdir/SUPABASE_WORKDIR was set verbatim. */
  readonly explicitWorkdir?: boolean;
}

function setup(options: SetupOptions = {}) {
  const out = mockOutput({
    format: options.format ?? "text",
    promptConfirmResponses: options.promptConfirmResponses,
  });
  const telemetry = mockTelemetryStateTracked();
  const workdir = options.workdir ?? tempRoot.current;
  const cliSettings = mockCommandSettings({
    workdir,
    explicitWorkdir: options.explicitWorkdir ?? false,
  });
  const analytics = mockContextualAnalytics();
  const layer = Layer.mergeAll(
    BunServices.layer,
    commandExecutorLayer,
    analytics.layer,
    mockProcessControl().layer,
    mockLinkedProjectCacheLayer,
    Stdio.layerTest({ args: Effect.succeed(["functions", "new", "hello"]) }),
    commandRuntimeLayer(["functions", "new"]).pipe(Layer.provide(BunCrypto.layer)),
    out.layer,
    telemetry.layer,
    cliSettings,
    configValuesLayer(),
    mockTty({
      stdinIsTty: options.stdinIsTty ?? false,
      stdoutIsTty: options.stdoutIsTty ?? false,
    }),
    mockStdin(options.stdinIsTty ?? false, options.stdinInput),
    Layer.succeed(YesFlag, options.yes ?? false),
    Layer.succeed(CliArgs, { args: [] }),
  );
  return { layer, out, telemetry, workdir, analytics };
}

describe("functions new integration", () => {
  it.effect("creates the default apikey scaffold, config snippet, and optional files", () => {
    const { layer, out, telemetry, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "hello-world", auth: "apikey" });

      const functionDir = path.join(workdir, "supabase", "functions", "hello-world");
      const entrypoint = yield* fs.readFileString(path.join(functionDir, "index.ts"));
      const config = yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"));

      expect(entrypoint).toContain('withSupabase({ auth: ["publishable", "secret"] }');
      expect(entrypoint).toContain("--header 'apiKey: sb_publishable_");
      expect(entrypoint).toContain("http://127.0.0.1:54321/functions/v1/hello-world");
      expect(config).toContain("[functions.hello-world]");
      expect(config).toContain("verify_jwt = false");
      expect(config).toContain('import_map = "./functions/hello-world/deno.json"');
      expect(yield* fs.readFileString(path.join(functionDir, "deno.json"))).toBe(
        FUNCTIONS_NEW_DENO_JSON,
      );
      expect(yield* fs.readFileString(path.join(functionDir, ".npmrc"))).toBe(FUNCTIONS_NEW_NPMRC);
      expect(out.stdoutText).toContain("Created new Function at ");
      expect(out.stdoutText).toContain(path.join("supabase", "functions", "hello-world"));
      expect(out.stderrText).toContain("Generate VS Code settings for Deno? [Y/n]");
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(true);
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the none-auth scaffold and keeps verify_jwt disabled", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "public-fn", auth: "none" });
      const entrypoint = yield* fs.readFileString(
        path.join(workdir, "supabase", "functions", "public-fn", "index.ts"),
      );
      const config = yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"));
      expect(entrypoint).toContain('withSupabase({ auth: "none" }');
      expect(entrypoint).toContain("--header 'Content-Type: application/json'");
      expect(config).toContain("verify_jwt = false");
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the user-auth scaffold and enables verify_jwt", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "user-fn", auth: "user" });
      const entrypoint = yield* fs.readFileString(
        path.join(workdir, "supabase", "functions", "user-fn", "index.ts"),
      );
      const config = yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"));
      expect(entrypoint).toContain('withSupabase({ auth: "user" }');
      expect(entrypoint).toContain("--header 'Authorization: Bearer <UserToken>'");
      expect(config).toContain("verify_jwt = true");
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses api.port and auth.publishable_key from config.toml when present", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "config.toml"),
        [
          'project_id = "test-project"',
          "",
          "[api]",
          "port = 54310",
          "",
          "[auth]",
          'publishable_key = "sb_publishable_custom"',
          "",
        ].join("\n"),
      );

      yield* functionsNew({ functionName: "customized", auth: "apikey" });
      const entrypoint = yield* fs.readFileString(
        path.join(workdir, "supabase", "functions", "customized", "index.ts"),
      );
      expect(entrypoint).toContain("http://127.0.0.1:54310/functions/v1/customized");
      expect(entrypoint).toContain("--header 'apiKey: sb_publishable_custom'");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails before writing anything when the existing config.toml is malformed", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(workdir, "supabase", "config.toml"), "not valid toml ][");

      const exit = yield* functionsNew({ functionName: "after-bad-config", auth: "none" }).pipe(
        Effect.exit,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* fs.exists(path.join(workdir, "supabase", "functions"))).toBe(false);
      expect(yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"))).toBe(
        "not valid toml ][",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on an invalid SUPABASE_API_PORT without creating the function directory", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const error = yield* functionsNew({ functionName: "hello", auth: "apikey" }).pipe(
        Effect.flip,
      );

      expect(error).toBeInstanceOf(CliConfigValueError);
      expect(yield* fs.exists(path.join(workdir, "supabase", "functions", "hello"))).toBe(false);
    }).pipe(Effect.provide(layer), (body) => withConfigEnv({ SUPABASE_API_PORT: "abc" }, body));
  });

  it.effect("records the failing config key on the failed command event", () => {
    const { layer, workdir, analytics } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "config.toml"),
        "[inbucket]\nenabled = true\n",
      );

      const exit = yield* functionsNew({ functionName: "hello", auth: "apikey" }).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(analytics.captured).toHaveLength(1);
      expect(analytics.captured[0]?.properties).toMatchObject({
        command: "functions new",
        exit_code: 1,
        error_category: "invalid_config",
        config_key: "inbucket",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("warns and skips the config append when the function is already declared", () => {
    const { layer, out, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "config.toml"),
        ["[functions.hello-world]", "enabled = true", ""].join("\n"),
      );

      yield* functionsNew({ functionName: "hello-world", auth: "apikey" });
      const config = yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"));
      expect(config.match(/\[functions\.hello-world\]/g) ?? []).toHaveLength(1);
      expect(out.stderrText).toContain("[functions.hello-world] is already declared in ");
    }).pipe(Effect.provide(layer));
  });

  describe("JSONC config", () => {
    const jsoncSource = [
      "{",
      "  // keep this comment",
      '  "api": { "port": 54321, },',
      "}",
      "",
    ].join("\n");

    it.effect("edits config.jsonc in place and never creates config.toml", () => {
      const { layer, workdir } = setup();
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.join(workdir, "supabase", "config.jsonc");
        yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
        yield* fs.writeFileString(configPath, jsoncSource);

        yield* functionsNew({ functionName: "hello-world", auth: "user" });

        const config = yield* fs.readFileString(configPath);
        expect(config).toContain("// keep this comment");
        expect(config).toContain('"api": { "port": 54321, },');
        expect(config).toContain('"hello-world"');
        expect(config).toContain('"verify_jwt": true');
        expect(config).toContain('"entrypoint": "./functions/hello-world/index.ts"');
        expect(yield* fs.exists(path.join(workdir, "supabase", "config.toml"))).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect("warns and leaves config.jsonc untouched when the function is declared", () => {
      const { layer, out, workdir } = setup();
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.join(workdir, "supabase", "config.jsonc");
        const declared = '{\n  // c\n  "functions": { "hello-world": { "enabled": true } },\n}\n';
        yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
        yield* fs.writeFileString(configPath, declared);

        yield* functionsNew({ functionName: "hello-world", auth: "apikey" });

        expect(yield* fs.readFileString(configPath)).toBe(declared);
        expect(out.stderrText).toContain("functions.hello-world is already declared in ");
        expect(out.stderrText).toContain("config.jsonc");
        expect(yield* fs.exists(path.join(workdir, "supabase", "config.toml"))).toBe(false);
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect("does not auto-generate IDE files when another function already exists", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const existingDir = path.join(workdir, "supabase", "functions", "existing");
      yield* fs.makeDirectory(existingDir, { recursive: true });
      yield* fs.writeFileString(path.join(existingDir, "index.ts"), "// existing\n");

      yield* functionsNew({ functionName: "second-fn", auth: "apikey" });
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(false);
      expect(yield* fs.exists(path.join(workdir, ".idea", "deno.xml"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("supports --yes by echoing the VS Code prompt and generating settings", () => {
    const { layer, out, workdir } = setup({ yes: true });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "with-yes", auth: "apikey" });
      expect(out.stderrText).toContain("Generate VS Code settings for Deno? [Y/n] y");
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "SUPABASE_YES=1 in the environment echoes the VS Code prompt and writes settings",
    () => {
      const { layer, out, workdir } = setup({ yes: false });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* functionsNew({ functionName: "with-env-yes", auth: "apikey" });
        expect(out.stderrText).toContain("Generate VS Code settings for Deno? [Y/n] y");
        expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(true);
      }).pipe(Effect.provide(layer), (body) => withConfigEnv({ SUPABASE_YES: "1" }, body));
    },
  );

  it.effect("piped `n` then `y` declines VS Code and writes IntelliJ settings", () => {
    // Scans one piped line per question, so "n\ny\n" answers VS Code=no,
    // IntelliJ=yes.
    const { layer, out, workdir } = setup({ stdinIsTty: false, stdinInput: "n\ny\n" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "piped-idea", auth: "apikey" });
      expect(out.stderrText).toContain("Generate VS Code settings for Deno? [Y/n] n");
      expect(out.stderrText).toContain("Generate IntelliJ IDEA settings for Deno? [y/N] y");
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(false);
      expect(yield* fs.exists(path.join(workdir, ".idea", "deno.xml"))).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes IntelliJ settings when VS Code is declined and IntelliJ is accepted", () => {
    const { layer, out, workdir } = setup({
      stdinIsTty: true,
      stdoutIsTty: true,
      promptConfirmResponses: [false, true],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "idea-fn", auth: "apikey" });
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(false);
      expect(yield* fs.exists(path.join(workdir, ".idea", "deno.xml"))).toBe(true);
      expect(out.stdoutText).toContain("Generated IntelliJ settings in .idea/deno.xml.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("stays payload-only in json mode without writing IDE files", () => {
    const { layer, out, workdir } = setup({ format: "json" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "json-fn", auth: "apikey" });
      expect(JSON.parse(out.stdoutText)).toMatchObject({
        path: path.join("supabase", "functions", "json-fn"),
        function_name: "json-fn",
        auth: "apikey",
      });
      expect(out.stderrText).not.toContain("Generate VS Code settings");
      expect(yield* fs.exists(path.join(workdir, ".vscode", "settings.json"))).toBe(false);
      expect(yield* fs.exists(path.join(workdir, ".idea", "deno.xml"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits structured success in stream-json mode", () => {
    const { layer, out } = setup({ format: "stream-json" });
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* functionsNew({ functionName: "stream-fn", auth: "user" });
      const success = out.events.find((event) => event.type === "result");
      expect(success?.data).toMatchObject({
        path: path.join("supabase", "functions", "stream-fn"),
        auth: "user",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on invalid function slugs", () => {
    const { layer, telemetry } = setup();
    return Effect.gen(function* () {
      const error = yield* functionsNew({ functionName: "@", auth: "none" }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(FunctionsNewInvalidSlugError);
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the entrypoint already exists", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dupeDir = path.join(workdir, "supabase", "functions", "dupe");
      yield* fs.makeDirectory(dupeDir, { recursive: true });
      yield* fs.writeFileString(path.join(dupeDir, "index.ts"), "// existing\n");
      const error = yield* functionsNew({ functionName: "dupe", auth: "apikey" }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(FunctionsNewFileExistsError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with a write error when config.toml cannot be appended", () => {
    const { layer, telemetry, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A read-only config.toml loads fine but makes the append write fail (EACCES).
      const configPath = path.join(workdir, "supabase", "config.toml");
      yield* fs.makeDirectory(path.dirname(configPath), { recursive: true });
      yield* fs.writeFileString(configPath, 'project_id = "test-project"\n');
      yield* fs.chmod(configPath, 0o444);
      const error = yield* functionsNew({ functionName: "write-fail", auth: "apikey" }).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(FunctionsNewWriteError);
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "fails without scaffolding anything when --workdir names a directory that does not exist at all",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const badWorkdir = path.join(tempRoot.current, "does-not-exist");
        const { layer, telemetry } = setup({ workdir: badWorkdir, explicitWorkdir: true });
        const error = yield* functionsNew({ functionName: "hello-world", auth: "apikey" }).pipe(
          Effect.flip,
          Effect.provide(layer),
        );
        expect(error).toBeInstanceOf(FunctionsNewWorkdirError);
        expect(error.message).toContain("failed to change workdir: chdir");
        expect(yield* fs.exists(path.join(badWorkdir, "supabase"))).toBe(false);
        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(BunServices.layer)),
  );
});
