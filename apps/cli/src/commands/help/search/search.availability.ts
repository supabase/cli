import { Cause, Effect, Exit, type FileSystem, Option, type Path, type Stdio } from "effect";

import { optInGates, resolveSelectedFeatures } from "../../../cli/feature-gates.ts";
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
  /** Why the opt-in settings could not be read, when they could not; every gated match then reads as off. */
  readonly unresolved: Option.Option<string>;
  /** The availability of each given gate, with the advice for turning on the ones that are off. */
  readonly describe: (
    gates: ReadonlyArray<ExperimentalFeature>,
  ) => Effect.Effect<
    (feature: ExperimentalFeature | undefined) => Availability,
    never,
    FileSystem.FileSystem | Path.Path | Stdio.Stdio
  >;
}

/**
 * Resolves the backend and the opt-in features the way root help does, for the project the
 * invocation targets. A setting that cannot be read leaves its commands not enabled; search
 * still succeeds.
 */
export const resolveSearchAvailability = Effect.gen(function* () {
  const workdir = yield* WorkdirFlag;
  const { cwd } = yield* RuntimeInfo;
  // `main.ts` resolved features for `help search` without a backend, because the command is
  // not stack-routed. With no command path here, the resolver reads the backend from the
  // project's settings, as it does for root help, so the search sees the active variants.
  const input = {
    args: Option.match(workdir, { onNone: () => [], onSome: (dir) => ["--workdir", dir] }),
    cwd,
  };
  const resolved = yield* Effect.exit(resolveSelectedFeatures(input));
  const features = Exit.isSuccess(resolved) ? Option.some(resolved.value) : Option.none();
  const isOn = (feature: ExperimentalFeature) =>
    Option.match(features, {
      onNone: () => false,
      onSome: (selected) => !optInGates[feature].isOff(selected),
    });
  const selection: ActiveSelection = Option.match(features, {
    onNone: () => "legacy",
    onSome: ({ stackBackend }) => (stackBackend === "stack" ? "stack" : "legacy"),
  });
  yield* Effect.annotateCurrentSpan({
    "search.selection": selection,
    "search.features_resolved": Exit.isSuccess(resolved),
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
    unresolved: Exit.isSuccess(resolved)
      ? Option.none()
      : Option.some(
          Option.match(Cause.findErrorOption(resolved.cause), {
            onNone: () => "the experimental settings could not be read",
            onSome: (error) => error.message,
          }),
        ),
    describe,
  } satisfies SearchAvailability;
}).pipe(Effect.withSpan("help.search.availability"));
