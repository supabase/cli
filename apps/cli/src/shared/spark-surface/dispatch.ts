import { Effect, type FileSystem, type Path } from "effect";
import type { Command } from "effect/cli";

import { resolveSparkEnabled } from "../../commands/experimental/spark/spark-project.ts";
import type { ExperimentalFeatureFlagError } from "../config/experimental-feature.ts";
import {
  SparkProjectRequiredError,
  SparkUnavailableError,
  SparkWrongSurfaceError,
} from "./errors.ts";
import { resolveInvocation } from "./invocation.ts";
import type { ProjectInfo, SurfaceStrategy } from "./strategy.ts";

/** Whether the invoked project opted into Spark; read once, before parsing. */
export const resolveProjectInfo = (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}): Effect.Effect<ProjectInfo, ExperimentalFeatureFlagError, FileSystem.FileSystem | Path.Path> =>
  Effect.map(resolveSparkEnabled(input), (spark) => ({ spark }));

export interface SurfaceDispatch {
  /** The argv to parse: the invoked one, or the one a proxy runs instead. */
  readonly args: ReadonlyArray<string>;
  /** Runs before parsing: the refusal or pointer failure, or the proxy notice. */
  readonly beforeParse: Effect.Effect<
    void,
    SparkUnavailableError | SparkWrongSurfaceError | SparkProjectRequiredError
  >;
}

/**
 * The one place Spark is checked for a command: the strategy's decision on `argv`, which
 * `postgresRoot` resolves. Shell completion is never intercepted.
 */
export const dispatchSurface = (
  strategy: SurfaceStrategy,
  postgresRoot: Command.Command.Any,
  argv: ReadonlyArray<string>,
  project: ProjectInfo,
): SurfaceDispatch => {
  if (argv[0] === "__complete" || argv[0] === "__completeNoDesc")
    return { args: argv, beforeParse: Effect.void };
  const result = strategy.intercept(resolveInvocation(postgresRoot, argv), project);
  switch (result.kind) {
    case "proceed":
      return { args: argv, beforeParse: Effect.void };
    case "refuse":
      return {
        args: argv,
        beforeParse: Effect.fail(new SparkUnavailableError({ message: result.text })),
      };
    case "redirect":
      return {
        args: argv,
        beforeParse: Effect.fail(new SparkWrongSurfaceError({ message: result.message })),
      };
    case "notSpark":
      return {
        args: argv,
        beforeParse: Effect.fail(new SparkProjectRequiredError({ message: result.message })),
      };
    case "proxy":
      return {
        args: result.argv,
        // Straight to stderr: the parser buffers `Console` and drops it when parsing fails.
        beforeParse: Effect.sync(() => {
          process.stderr.write(`${result.notice}\n`);
        }),
      };
  }
};
