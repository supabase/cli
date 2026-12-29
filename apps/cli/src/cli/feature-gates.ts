import { Effect } from "effect";
import { resolveProjectStateSelection } from "../command-internal/stack-backend.ts";
import { resolveApiCommandFeatures } from "../commands/api/api-command-features.ts";
import { resolveComputeEnabled } from "../commands/experimental/compute/compute-backend.ts";
import { resolveTracesEnabled } from "../commands/experimental/traces/traces-backend.ts";
import type { ExperimentalFeature } from "../shared/config/experimental-feature.ts";
import type { cliEntrypointForFeatures } from "./root.ts";

export type SelectedFeatures = Parameters<typeof cliEntrypointForFeatures>[0];

/** Every feature off on the default backend: what startup falls back to when selection fails. */
export const legacyFeatures = {
  stackBackend: "legacy",
  computeEnabled: false,
  tracesEnabled: false,
  apiFeatures: [],
} as const satisfies SelectedFeatures;

export interface OptInGate {
  readonly isOff: (features: SelectedFeatures) => boolean;
  /** The features with this one turned on, to build the root that holds its commands. */
  readonly optIn: (features: SelectedFeatures) => SelectedFeatures;
  /** The features with this one turned off, to find the commands that exist only because it is on. */
  readonly optOut: (features: SelectedFeatures) => SelectedFeatures;
}

// A Record over every experimental feature, so a new feature fails typecheck until it is handled.
export const optInGates: Record<ExperimentalFeature, OptInGate> = {
  stack: {
    isOff: (features) => features.stackBackend !== "stack",
    optIn: (features) => ({ ...features, stackBackend: "stack" }),
    optOut: (features) => ({ ...features, stackBackend: "legacy" }),
  },
  compute: {
    isOff: (features) => !features.computeEnabled,
    optIn: (features) => ({ ...features, computeEnabled: true }),
    optOut: (features) => ({ ...features, computeEnabled: false }),
  },
  traces: {
    isOff: (features) => !features.tracesEnabled,
    optIn: (features) => ({ ...features, tracesEnabled: true }),
    optOut: (features) => ({ ...features, tracesEnabled: false }),
  },
  warehouse: {
    isOff: (features) => !features.apiFeatures?.includes("warehouse"),
    optIn: (features) => ({
      ...features,
      apiFeatures: [...(features.apiFeatures ?? []), "warehouse"],
    }),
    optOut: (features) => ({
      ...features,
      apiFeatures: (features.apiFeatures ?? []).filter((feature) => feature !== "warehouse"),
    }),
  },
};

/**
 * Each setting that selects features, resolved on its own, so a caller can keep the ones that
 * resolved when another fails. Only the settings' own errors are captured; a defect still fails.
 */
export const resolveFeatureSettings = (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}) =>
  Effect.all({
    backend: Effect.result(resolveProjectStateSelection(input)),
    compute: Effect.result(resolveComputeEnabled(input)),
    traces: Effect.result(resolveTracesEnabled(input)),
    api: Effect.result(resolveApiCommandFeatures(input)),
  });

/** The features this invocation runs with, as each backend and experimental setting resolves them. */
export const resolveSelectedFeatures = (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}) =>
  Effect.gen(function* () {
    const { projectState, stackBackend } = yield* resolveProjectStateSelection(input);
    const computeEnabled = yield* resolveComputeEnabled(input);
    const tracesEnabled = yield* resolveTracesEnabled(input);
    const apiFeatures = yield* resolveApiCommandFeatures(input);
    return { projectState, stackBackend, computeEnabled, tracesEnabled, apiFeatures };
  });
