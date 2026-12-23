import { Effect, type FileSystem, Option, type Path, Result, type Stdio } from "effect";

import {
  optInGates,
  resolveFeatureSettings,
  type SelectedFeatures,
} from "../../../cli/feature-gates.ts";
import type { ActiveSelection } from "../../../command-search/surface/surface.schema.ts";
import { experimentalOptInAdvice } from "../../../command-internal/config-advice.ts";
import { WorkdirFlag } from "../../../command-internal/global-flags.ts";
import {
  type ExperimentalFeature,
  readExperimentalShellOverrides,
  readProjectConfigFileRef,
} from "../../../shared/config/experimental-feature.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import type { HelpSearchMatch } from "./search.result.ts";

type Availability = HelpSearchMatch["availability"];

const ALWAYS_AVAILABLE: Availability = { enabled: true, requires: null, enable: null };

interface SearchAvailability {
  /** The backend whose variant of a command search returns, so it agrees with the `--help` that follows. */
  readonly selection: ActiveSelection;
  /** Why the backend setting could not be read, when it could not; search then uses the default backend. */
  readonly backendUnresolved: Option.Option<string>;
  /** Why each opt-in that could not be read failed; its commands read as not enabled. */
  readonly unresolvedGates: ReadonlyMap<ExperimentalFeature, string>;
  /** The availability of each given gate, with the advice for turning on the ones that are off. */
  readonly describe: (
    gates: ReadonlyArray<ExperimentalFeature>,
  ) => Effect.Effect<
    (feature: ExperimentalFeature | undefined) => Availability,
    never,
    FileSystem.FileSystem | Path.Path | Stdio.Stdio
  >;
}

/** The setting each opt-in is read from, so one bad setting leaves only its own gates unknown. */
const settingOf = {
  stack: "backend",
  compute: "compute",
  traces: "traces",
  warehouse: "api",
} as const satisfies Record<ExperimentalFeature, string>;

/**
 * Resolves the backend and each opt-in feature the way root help does, for the project the
 * invocation targets. Each setting is read on its own: one that cannot be read leaves only what it
 * controls at its default, and search still succeeds. Only the settings' own errors fall back; a
 * defect still fails the command.
 */
export const resolveSearchAvailability = Effect.gen(function* () {
  const workdir = yield* WorkdirFlag;
  const { cwd } = yield* RuntimeInfo;
  // `main.ts` resolved features for `help search` without a backend, because the command is
  // not stack-routed. With no command path here, each resolver reads the project's settings, as
  // it does for root help, so the search sees the active variants.
  const input = {
    args: Option.match(workdir, { onNone: () => [], onSome: (dir) => ["--workdir", dir] }),
    cwd,
  };
  const settings = yield* resolveFeatureSettings(input);
  const valueOr = <A, E>(result: Result.Result<A, E>, fallback: A): A =>
    Result.isSuccess(result) ? result.success : fallback;
  const features: SelectedFeatures = {
    stackBackend: Result.isSuccess(settings.backend)
      ? settings.backend.success.stackBackend
      : undefined,
    computeEnabled: valueOr(settings.compute, false),
    tracesEnabled: valueOr(settings.traces, false),
    apiFeatures: valueOr(settings.api, []),
  };
  const failureOf = (result: Result.Result<unknown, { readonly message: string }>) =>
    Result.isFailure(result) ? [result.failure.message] : [];
  const failures = new Map(
    (Object.keys(settings) as Array<keyof typeof settings>).flatMap((setting) =>
      failureOf(settings[setting]).map((message) => [setting, message] as const),
    ),
  );
  const unresolvedGates = new Map(
    (Object.keys(settingOf) as Array<ExperimentalFeature>).flatMap((feature) => {
      const message = failures.get(settingOf[feature]);
      return message === undefined ? [] : [[feature, message] as const];
    }),
  );
  const isOn = (feature: ExperimentalFeature) =>
    !unresolvedGates.has(feature) && !optInGates[feature].isOff(features);
  const selection: ActiveSelection = features.stackBackend === "stack" ? "stack" : "legacy";
  yield* Effect.annotateCurrentSpan({
    "search.selection": selection,
    "search.features_resolved": failures.size === 0,
  });

  const describe: SearchAvailability["describe"] = Effect.fnUntraced(function* (gates) {
    const off = [...new Set(gates)].filter((feature) => !isOn(feature));
    const configFile = off.length === 0 ? undefined : yield* readProjectConfigFileRef(input);
    const advice = new Map<ExperimentalFeature, string>();
    for (const feature of off) {
      const shellOverrides = yield* readExperimentalShellOverrides(feature);
      advice.set(feature, experimentalOptInAdvice(feature, configFile, shellOverrides));
    }
    return (feature: ExperimentalFeature | undefined): Availability =>
      feature === undefined
        ? ALWAYS_AVAILABLE
        : {
            enabled: !advice.has(feature),
            requires: `experimental.${feature}`,
            enable: advice.get(feature) ?? null,
          };
  });

  return {
    selection,
    backendUnresolved: Option.fromNullishOr(failures.get("backend")),
    unresolvedGates,
    describe,
  } satisfies SearchAvailability;
}).pipe(Effect.withSpan("help.search.availability"));
