#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Layer, Stdio } from "effect";
import { FetchHttpClient } from "effect/http";
import { runCli } from "../shared/cli/run.ts";
import { upgradeNoticeHook } from "../command-internal/upgrade-notice.ts";
import { analyticsLayerFor } from "../telemetry/analytics.layer.ts";
import { defaultCompleteDeps, tryComplete } from "./complete.ts";
import { resolveProjectStateSelection } from "../command-internal/stack-backend.ts";
import { resolveComputeEnabled } from "../commands/experimental/compute/compute-backend.ts";
import { dispatchSurface, resolveProjectInfo } from "../shared/spark-surface/dispatch.ts";
import { surfaceStrategy } from "../shared/spark-surface/surface-strategy.ts";
import { cliConfigProviderLayer } from "../shared/config/cli-config-provider.layer.ts";
import { cliEntrypointForFeatures, postgresRoot } from "./root.ts";

const args = await Effect.runPromise(
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.args;
  }).pipe(Effect.provide(BunServices.layer)),
);

const projectExit = await Effect.runPromiseExit(
  resolveProjectInfo({ args, cwd: process.cwd() }).pipe(
    Effect.provide(Layer.mergeAll(BunServices.layer, cliConfigProviderLayer)),
  ),
);
const project = Exit.isSuccess(projectExit) ? projectExit.value : { spark: false };
const dispatch = dispatchSurface(surfaceStrategy, postgresRoot, args, project);

const selectionExit = await Effect.runPromiseExit(
  Effect.gen(function* () {
    const { projectState, stackBackend } = yield* resolveProjectStateSelection({
      args: dispatch.args,
      cwd: process.cwd(),
    });
    const computeEnabled = yield* resolveComputeEnabled({
      args: dispatch.args,
      cwd: process.cwd(),
    });
    if (Exit.isFailure(projectExit)) return yield* Effect.failCause(projectExit.cause);
    return { projectState, stackBackend, computeEnabled, sparkEnabled: project.spark };
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, cliConfigProviderLayer))),
);
const { rootCommand: selectedRoot, agentDefaultOutputFormat } = cliEntrypointForFeatures(
  Exit.isSuccess(selectionExit)
    ? selectionExit.value
    : { stackBackend: "legacy", computeEnabled: false },
  dispatch.args,
);
const selectionCause = Exit.isFailure(selectionExit) ? selectionExit.cause : undefined;
// A routing failure wins over the surface's decision: the command could not be selected.
const beforeParse = Effect.gen(function* () {
  if (selectionCause) return yield* Effect.failCause(selectionCause);
  yield* dispatch.beforeParse;
});
const selectedProjectState = Exit.isSuccess(selectionExit)
  ? selectionExit.value.projectState
  : undefined;

if (
  !(await Effect.runPromise(
    tryComplete(
      defaultCompleteDeps(
        Exit.isSuccess(selectionExit) ? selectedRoot : undefined,
        selectionCause,
        selectedProjectState !== undefined && Exit.isSuccess(selectedProjectState)
          ? selectedProjectState.value
          : "legacy",
      ),
    ),
  ))
) {
  await Effect.runPromise(
    runCli(selectedRoot, {
      analyticsLayer: analyticsLayerFor(
        selectedProjectState !== undefined && Exit.isSuccess(selectedProjectState)
          ? selectedProjectState.value
          : "legacy",
      ).pipe(Layer.provide(FetchHttpClient.layer)),
      agentDefaultOutputFormat,
      afterSuccess: upgradeNoticeHook,
      args: dispatch.args,
      beforeParse,
      helpSections: (commandPath) => surfaceStrategy.helpSections(commandPath, project),
    }),
  );
}
