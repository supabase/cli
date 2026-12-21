import { Effect, Option, Path, Stdio } from "effect";
import { deployFunctions, validateDeployInputs } from "../../../shared/functions/deploy.ts";
import { resolveEdgeRuntimeVersionPin } from "../../../shared/functions/functions.shared.ts";
import { aqua, bold, yellow } from "../../../command-internal/colors.ts";
import { functionsLocalConfigLoader } from "../../../command-internal/functions-local-config.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import type { FunctionsDeployFlags } from "./deploy.command.ts";
import { appendPathWithoutCredentials } from "../../../command-internal/append-path-without-credentials.ts";

export const resolveDeployProject = Effect.fn("functions.deploy.resolveProject")(function* (
  flags: FunctionsDeployFlags,
) {
  const { workdir } = yield* CommandSettings;
  const stdio = yield* Stdio.Stdio;
  const rawArgs = yield* stdio.args;
  const edgeRuntimeVersion = yield* resolveEdgeRuntimeVersionPin(workdir);
  const bundler = yield* validateDeployInputs(flags, rawArgs);
  const projectRef = yield* resolveProjectTarget(flags);
  return { projectRef, rawArgs, edgeRuntimeVersion, bundler };
});

export const functionsDeploy = Effect.fn("functions.deploy")(function* (
  flags: FunctionsDeployFlags,
  { bundler, ...project }: Effect.Success<ReturnType<typeof resolveDeployProject>>,
) {
  yield* Effect.annotateCurrentSpan("project.ref", project.projectRef);
  const api = yield* CommandPlatformApi;
  const settings = yield* CommandSettings;
  const { cwd } = yield* RuntimeInfo;
  const path = yield* Path.Path;
  const ux = yield* CommandUX;
  const url = appendPathWithoutCredentials(
    settings.dashboardUrl,
    `project/${project.projectRef}/functions`,
  );
  const result = yield* deployFunctions(
    flags,
    {
      ...project,
      api,
      apiMaxRetries: settings.apiMaxRetries,
      flagCwd: cwd,
      projectRoot: settings.workdir,
      supabaseDir: path.join(settings.workdir, "supabase"),
      localConfigLoader: functionsLocalConfigLoader,
      styleEmphasis: (text) => bold(text),
      styleWarning: (text) => yellow(text),
      onUploadComplete: (slugs, nothingToDeployMessage) =>
        Option.isSome(nothingToDeployMessage)
          ? ux.writeStderrLine(nothingToDeployMessage.value, { suppressInMachineMode: true })
          : ux
              .writeStdoutLine(
                () =>
                  `Deployed Functions on project ${aqua(project.projectRef, process.stdout)}: ${slugs.join(", ")}`,
              )
              .pipe(
                Effect.andThen(
                  ux.writeStdoutLine(
                    () => `You can inspect your deployment in the Dashboard: ${url}`,
                  ),
                ),
              ),
    },
    bundler,
  );
  return {
    output: {
      project_ref: project.projectRef,
      functions: result.uniqueSlugs,
      dashboard_url: url,
      message: Option.getOrElse(result.nothingToDeployMessage, () => "Deployed Functions."),
    },
  };
});
