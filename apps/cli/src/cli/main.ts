#!/usr/bin/env node
import * as Platform from "../shared/runtime/platform.ts";
import { Effect, Exit, Layer, Record as Rec, Stdio } from "effect";
import { FetchHttpClient } from "effect/http";
import { runCli } from "../shared/cli/run.ts";
import { keepClosedPipesNonFatal } from "../shared/runtime/process-control.layer.ts";
import { upgradeNoticeHook } from "../command-internal/upgrade-notice.ts";
import { analyticsLayerFor } from "../telemetry/analytics.layer.ts";
import { defaultCompleteDeps, tryComplete } from "./complete.ts";
import {
  readExperimentalShellOverrides,
  readProjectConfigFileRef,
} from "../shared/config/experimental-feature.ts";
import { cliConfigProviderLayer } from "../shared/config/cli-config-provider.layer.ts";
import { legacyFeatures, optInGates, resolveSelectedFeatures } from "./feature-gates.ts";
import { cliEntrypointForFeatures, rootCommandForFeatures } from "./root.ts";

keepClosedPipesNonFatal();

const args = await Effect.runPromise(
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.args;
  }).pipe(Effect.provide(Platform.layer)),
);

// One run for the selection and the opt-in advice inputs, so startup builds the services once.
const { selectionExit, offFeatures, configFile } = await Effect.runPromise(
  Effect.gen(function* () {
    const selectionExit = yield* Effect.exit(
      Effect.suspend(() => resolveSelectedFeatures({ args, cwd: process.cwd() })),
    );
    const features = Exit.isSuccess(selectionExit) ? selectionExit.value : legacyFeatures;
    const off = Rec.keys(optInGates).filter((feature) => optInGates[feature].isOff(features));
    if (off.length === 0) return { selectionExit, offFeatures: [], configFile: undefined };
    const offFeatures = yield* Effect.forEach(off, (feature) =>
      readExperimentalShellOverrides(feature).pipe(
        Effect.map((shellOverrides) => ({ feature, shellOverrides })),
      ),
    );
    const configFile = yield* readProjectConfigFileRef({ args, cwd: process.cwd() });
    return { selectionExit, offFeatures, configFile };
  }).pipe(Effect.provide(Layer.mergeAll(Platform.layer, cliConfigProviderLayer))),
);
const selectedFeatures = Exit.isSuccess(selectionExit) ? selectionExit.value : legacyFeatures;
const { rootCommand: selectedRoot, agentDefaultOutputFormat } = cliEntrypointForFeatures(
  selectedFeatures,
  args,
);
const optInRoots = offFeatures.map(({ feature, shellOverrides }) => ({
  feature,
  root: rootCommandForFeatures(optInGates[feature].optIn(selectedFeatures)),
  shellOverrides,
}));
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
      ...(configFile ? { configFile } : {}),
      afterSuccess: upgradeNoticeHook,
      ...(selectionCause ? { beforeParse: Effect.failCause(selectionCause) } : {}),
    }),
  );
}
