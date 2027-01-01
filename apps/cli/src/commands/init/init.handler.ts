import { Effect, Option, Path } from "effect";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { initProject, resolveInitMigrationChecks } from "../../shared/init/project-init.ts";
import { escapeControlCharacters } from "../../shared/output/escape-control-characters.ts";
import { Output } from "../../shared/output/output.service.ts";
import { envOption } from "../../shared/config/env-option.ts";
import { resolveExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import { bold } from "../../command-internal/colors.ts";
import { WorkdirFlag, resolveYes } from "../../command-internal/global-flags.ts";
import { shellQuoteArgument } from "../../command-internal/shell-quote.ts";
import { showInitStackNote } from "../../command-internal/stack-nudge.ts";
import { InitConfigExistsError } from "./init.errors.ts";
import type { InitFlags } from "./init.command.ts";

export const init = Effect.fn("init")(function* (flags: InitFlags) {
  const output = yield* Output;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const workdirEnvValue = yield* envOption("SUPABASE_WORKDIR");
  const workdir = Option.orElse(yield* WorkdirFlag, () =>
    Option.filter(workdirEnvValue, (value) => value.length > 0),
  );

  const experimentalStack = yield* resolveExperimentalFeature({
    feature: "stack",
    configValue: Effect.succeed(false),
  });
  const migrationChecks = yield* resolveInitMigrationChecks;

  const targetDir = Option.isSome(workdir)
    ? path.resolve(runtimeInfo.cwd, workdir.value)
    : runtimeInfo.cwd;
  const shownDir = escapeControlCharacters(targetDir);
  if (targetDir !== runtimeInfo.cwd) {
    yield* output.raw(`Using workdir ${bold(shownDir)}\n`, "stderr");
  }

  const result = yield* initProject({
    cwd: targetDir,
    force: flags.force,
    useOrioledb: flags.useOrioledb,
    interactive: flags.interactive,
    // `--yes`/`SUPABASE_YES` auto-accepts the `-i` IDE prompts with the established stderr
    // echo instead of prompting.
    yes: yield* resolveYes,
    withVscodeSettings: flags.withVscodeWorkspace || flags.withVscodeSettings,
    withIntellijSettings: flags.withIntellijSettings,
    experimentalStack,
    migrationChecks,
  });
  yield* Effect.annotateCurrentSpan({
    "init.created": result.created,
    "init.force": flags.force,
    "init.use_orioledb": flags.useOrioledb,
    "init.experimental_stack": experimentalStack,
    "init.migration_checks": migrationChecks,
  });

  const shellPlatform = runtimeInfo.platform === "win32" ? "windows" : "posix";
  if (!result.created) {
    // The path in this message is always the relative `supabase/<existing config file>`,
    // regardless of cwd or `--workdir`. Windows uses a backslash and "The file exists.";
    // POSIX uses a forward slash and "file exists".
    const configFile = path.basename(result.configPath);
    const message =
      runtimeInfo.platform === "win32"
        ? `failed to create config file: open supabase\\${configFile}: The file exists.`
        : `failed to create config file: open supabase/${configFile}: file exists`;
    const workdirArgument = Option.isSome(workdir)
      ? ` --workdir ${shellQuoteArgument(targetDir, shellPlatform)}`
      : "";
    return yield* new InitConfigExistsError({
      message,
      suggestion:
        shownDir === targetDir
          ? `Run supabase init --force${workdirArgument} to overwrite existing config file.`
          : `Pass --force to overwrite existing config file in ${shownDir}.`,
    });
  }

  yield* output.raw("Finished supabase init.\n");
  yield* showInitStackNote({
    experimentalStack,
    workdir: Option.isSome(workdir) ? targetDir : undefined,
    useOrioledb: flags.useOrioledb,
    platform: shellPlatform,
  });
});
