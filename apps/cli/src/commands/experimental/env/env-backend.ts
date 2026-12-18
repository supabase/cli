import { Effect, type FileSystem, type Path, type Stdio } from "effect";
import {
  ExperimentalFeatureFlagError,
  readExperimentalFeatureConfig,
  resolveExperimentalFeature,
} from "../../../shared/config/experimental-feature.ts";
import { routingArgsFor } from "../../../command-internal/routing-args.ts";

/** Whether the experimental `env` family is enabled for this invocation. */
export const resolveEnvironmentsEnabled = (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}): Effect.Effect<
  boolean,
  ExperimentalFeatureFlagError,
  FileSystem.FileSystem | Path.Path | Stdio.Stdio
> =>
  Effect.gen(function* () {
    const routing = routingArgsFor(input.args);
    if (routing === undefined) return false;
    const { routingArgs, path } = routing;
    if (path[0] !== undefined && path[0] !== "env") return false;
    return yield* resolveExperimentalFeature({
      feature: "environments",
      configValue: readExperimentalFeatureConfig({
        feature: "environments",
        ...input,
        args: routingArgs,
      }),
    });
  });
