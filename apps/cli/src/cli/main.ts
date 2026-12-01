#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Layer, Stdio } from "effect";
import { FetchHttpClient } from "effect/http";
import { runCli } from "../shared/cli/run.ts";
import { upgradeNoticeHook } from "../command-internal/upgrade-notice.ts";
import { analyticsLayerFor } from "../telemetry/analytics.layer.ts";
import { defaultCompleteDeps, tryComplete } from "./complete.ts";
import { resolveProjectStateSelection } from "../command-internal/stack-backend.ts";
import { resolveApiCommandFeatures } from "../commands/api/api-command-features.ts";
import { resolveComputeEnabled } from "../commands/experimental/compute/compute-backend.ts";
import { resolveEnvironmentsEnabled } from "../commands/experimental/env/env-backend.ts";
import { cliConfigProviderLayer } from "../shared/config/cli-config-provider.layer.ts";
import { cliEntrypointForFeatures, rootCommandForFeatures } from "./root.ts";

const args = await Effect.runPromise(
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.args;
  }).pipe(Effect.provide(BunServices.layer)),
);

const selectionExit = await Effect.runPromiseExit(
  Effect.gen(function* () {
    const { projectState, stackBackend } = yield* resolveProjectStateSelection({
      args,
      cwd: process.cwd(),
    });
    const computeEnabled = yield* resolveComputeEnabled({
      args,
      cwd: process.cwd(),
    });
    const environmentsEnabled = yield* resolveEnvironmentsEnabled({
      args,
      cwd: process.cwd(),
    });
    const apiFeatures = yield* resolveApiCommandFeatures({
      args,
      cwd: process.cwd(),
    });
    return { projectState, stackBackend, computeEnabled, environmentsEnabled, apiFeatures };
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, cliConfigProviderLayer))),
);
const selectedFeatures = Exit.isSuccess(selectionExit)
  ? selectionExit.value
  : ({
      stackBackend: "legacy",
      computeEnabled: false,
      environmentsEnabled: false,
      apiFeatures: [],
    } as const);
const { rootCommand: selectedRoot, agentDefaultOutputFormat } = cliEntrypointForFeatures(
  selectedFeatures,
  args,
);
const stackRootCommand =
  selectedFeatures.stackBackend === "stack"
    ? undefined
    : rootCommandForFeatures({ ...selectedFeatures, stackBackend: "stack" });
const optInRoots = [
  ...(stackRootCommand ? [{ feature: "stack" as const, root: stackRootCommand }] : []),
  ...(selectedFeatures.computeEnabled
    ? []
    : [
        {
          feature: "compute" as const,
          root: rootCommandForFeatures({ ...selectedFeatures, computeEnabled: true }),
        },
      ]),
  ...(selectedFeatures.environmentsEnabled
    ? []
    : [
        {
          feature: "environments" as const,
          root: rootCommandForFeatures({ ...selectedFeatures, environmentsEnabled: true }),
        },
      ]),
];
const selectionCause = Exit.isFailure(selectionExit) ? selectionExit.cause : undefined;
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
      optInRoots,
      afterSuccess: upgradeNoticeHook,
      ...(selectionCause ? { beforeParse: Effect.failCause(selectionCause) } : {}),
    }),
  );
}
