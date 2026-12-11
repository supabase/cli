import { Effect, Option, Stdio } from "effect";
import { downloadFunctions, validateDownloadInputs } from "../../../shared/functions/download.ts";
import { resolveEdgeRuntimeVersionPin } from "../../../shared/functions/functions.shared.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { aqua, bold, yellow } from "../../../command-internal/colors.ts";
import { functionsLocalConfigLoader } from "../../../command-internal/functions-local-config.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import type { FunctionsDownloadFlags } from "./download.command.ts";

export const resolveDownloadProject = Effect.fn("functions.download.resolveProject")(function* (
  flags: FunctionsDownloadFlags,
) {
  const { workdir } = yield* CommandSettings;
  const stdio = yield* Stdio.Stdio;
  const rawArgs = yield* stdio.args;
  const edgeRuntimeVersion = yield* resolveEdgeRuntimeVersionPin(workdir);
  yield* validateDownloadInputs(flags, rawArgs);
  const projectRef = yield* resolveProjectTarget(flags);
  return { projectRef, rawArgs, edgeRuntimeVersion };
});

export const functionsDownload = Effect.fn("functions.download")(function* (
  flags: FunctionsDownloadFlags,
  project: Effect.Success<ReturnType<typeof resolveDownloadProject>>,
) {
  yield* Effect.annotateCurrentSpan("project.ref", project.projectRef);
  const api = yield* CommandPlatformApi;
  const { workdir } = yield* CommandSettings;
  const result = yield* downloadFunctions(flags, {
    ...project,
    api,
    projectRoot: workdir,
    localConfigLoader: functionsLocalConfigLoader,
    styleEmphasis: (text) => bold(text),
    styleAqua: (text) => aqua(text),
    styleWarning: (text) => yellow(text),
  });
  const ux = yield* CommandUX;
  if (result.empty) {
    yield* ux.writeStderrLine(`No functions found in project  ${result.projectRef}`, {
      suppressInMachineMode: true,
    });
  } else if (Option.isNone(flags.functionName)) {
    yield* ux.writeStderrLine(
      `Successfully downloaded all functions from project ${result.projectRef}`,
      {
        suppressInMachineMode: true,
      },
    );
  }
  yield* Effect.annotateCurrentSpan({ "function.count": result.slugs.length });
  return {
    output: {
      function_slugs: result.slugs,
      project_ref: result.projectRef,
      message: result.empty ? "No functions found." : "Downloaded Edge Function source.",
    },
  };
});
