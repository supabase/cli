import { Effect, Option, Path } from "effect";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { initProject } from "../../shared/init/project-init.ts";
import { Output } from "../../shared/output/output.service.ts";
import { resolveExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import { WorkdirFlag, resolveYes } from "../../command-internal/global-flags.ts";
import { InitConfigExistsError } from "./init.errors.ts";
import { writeSparkOptIn } from "./spark-opt-in.ts";
import { sparkCommandName } from "../../shared/spark-surface/arm-form.ts";
import type { InitFlags } from "./init.command.ts";

export const init = Effect.fn("init")(function* (flags: InitFlags, sparkOptIn = false) {
  const output = yield* Output;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const workdir = yield* WorkdirFlag;
  const command = sparkOptIn ? sparkCommandName("init") : "supabase init";

  const experimentalStack = yield* resolveExperimentalFeature({
    feature: "stack",
    configValue: Effect.succeed(false),
  });

  const result = yield* initProject({
    cwd: Option.isSome(workdir) ? path.resolve(runtimeInfo.cwd, workdir.value) : runtimeInfo.cwd,
    force: flags.force,
    useOrioledb: flags.useOrioledb,
    interactive: flags.interactive,
    // `--yes`/`SUPABASE_YES` auto-accepts the `-i` IDE prompts with the established stderr
    // echo instead of prompting.
    yes: yield* resolveYes,
    withVscodeSettings: flags.withVscodeWorkspace || flags.withVscodeSettings,
    withIntellijSettings: flags.withIntellijSettings,
    experimentalStack,
  });
  yield* Effect.annotateCurrentSpan({
    "init.created": result.created,
    "init.force": flags.force,
    "init.use_orioledb": flags.useOrioledb,
    "init.experimental_stack": experimentalStack,
    "init.spark": sparkOptIn,
  });

  if (!result.created) {
    // The path in this message is always the relative `supabase/<existing config file>`,
    // regardless of cwd or `--workdir`. Windows uses a backslash and "The file exists.";
    // POSIX uses a forward slash and "file exists".
    const configFile = path.basename(result.configPath);
    const message =
      runtimeInfo.platform === "win32"
        ? `failed to create config file: open supabase\\${configFile}: The file exists.`
        : `failed to create config file: open supabase/${configFile}: file exists`;
    return yield* new InitConfigExistsError({
      message,
      suggestion: `Run ${command} --force to overwrite existing config file.`,
    });
  }

  if (sparkOptIn) yield* writeSparkOptIn(result.configPath);
  yield* output.raw(`Finished ${command}.\n`);
});
