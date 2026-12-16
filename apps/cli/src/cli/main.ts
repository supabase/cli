#!/usr/bin/env node
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, Layer, Record as Rec, Stdio } from "effect";
import { FetchHttpClient } from "effect/http";
import { runCli } from "../shared/cli/run.ts";
import { upgradeNoticeHook } from "../command-internal/upgrade-notice.ts";
import { analyticsLayerFor } from "../telemetry/analytics.layer.ts";
import { defaultCompleteDeps, tryComplete } from "./complete.ts";
import { resolveProjectStateSelection } from "../command-internal/stack-backend.ts";
import { resolveApiCommandFeatures } from "../commands/api/api-command-features.ts";
import { resolveComputeEnabled } from "../commands/experimental/compute/compute-backend.ts";
import { resolveTracesEnabled } from "../commands/experimental/traces/traces-backend.ts";
import {
  type ExperimentalFeature,
  readExperimentalShellOverrides,
  readProjectConfigFileRef,
} from "../shared/config/experimental-feature.ts";
import { cliConfigProviderLayer } from "../shared/config/cli-config-provider.layer.ts";
import { cliEntrypointForFeatures, rootCommandForFeatures } from "./root.ts";

// Raw diagnostic writes (`--debug`, warnings) bypass the output layer, and under Node a write to a
// closed stderr emits EPIPE on the stream, which kills the process when nothing listens. A closed
// stderr only drops diagnostics, as the output layer already does for its own writes.
process.stderr.on("error", () => {});

const args = await Effect.runPromise(
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.args;
  }).pipe(Effect.provide(NodeServices.layer)),
);

const selection = Effect.gen(function* () {
  const { projectState, stackBackend } = yield* resolveProjectStateSelection({
    args,
    cwd: process.cwd(),
  });
  const computeEnabled = yield* resolveComputeEnabled({
    args,
    cwd: process.cwd(),
  });
  const tracesEnabled = yield* resolveTracesEnabled({
    args,
    cwd: process.cwd(),
  });
  const apiFeatures = yield* resolveApiCommandFeatures({
    args,
    cwd: process.cwd(),
  });
  return { projectState, stackBackend, computeEnabled, tracesEnabled, apiFeatures };
});
const legacyFeatures = {
  stackBackend: "legacy",
  computeEnabled: false,
  tracesEnabled: false,
  apiFeatures: [],
} as const;

type SelectedFeatures = Parameters<typeof cliEntrypointForFeatures>[0];

interface OptInGate {
  readonly isOff: (features: SelectedFeatures) => boolean;
  /** The features with this one turned on, to build the root that holds its commands. */
  readonly optIn: (features: SelectedFeatures) => SelectedFeatures;
}

// A Record over every experimental feature, so a new feature fails typecheck until it is handled.
const optInGates: Record<ExperimentalFeature, OptInGate> = {
  stack: {
    isOff: (features) => features.stackBackend !== "stack",
    optIn: (features) => ({ ...features, stackBackend: "stack" }),
  },
  compute: {
    isOff: (features) => !features.computeEnabled,
    optIn: (features) => ({ ...features, computeEnabled: true }),
  },
  traces: {
    isOff: (features) => !features.tracesEnabled,
    optIn: (features) => ({ ...features, tracesEnabled: true }),
  },
  warehouse: {
    isOff: (features) => !features.apiFeatures?.includes("warehouse"),
    optIn: (features) => ({
      ...features,
      apiFeatures: [...(features.apiFeatures ?? []), "warehouse"],
    }),
  },
};

// One run for the selection and the opt-in advice inputs, so startup builds the services once.
const { selectionExit, offFeatures, configFile } = await Effect.runPromise(
  Effect.gen(function* () {
    const selectionExit = yield* Effect.exit(selection);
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, cliConfigProviderLayer))),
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
