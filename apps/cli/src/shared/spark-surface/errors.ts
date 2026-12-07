import { Data, Runtime } from "effect";

import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../telemetry/error-actionability.ts";
import { SPARK_REFUSAL_EXIT_CODE, SPARK_WRONG_SURFACE_EXIT_CODE } from "./markers.ts";

/** The command, or a flag, is not available on Spark projects. */
export class SparkUnavailableError extends Data.TaggedError("SparkUnavailableError")<{
  readonly message: string;
}> {
  override readonly [Runtime.errorExitCode]: number = SPARK_REFUSAL_EXIT_CODE;

  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** A Spark project's command was run in a form this build's surface does not use for it. */
export class SparkWrongSurfaceError extends Data.TaggedError("SparkWrongSurfaceError")<{
  readonly message: string;
}> {
  override readonly [Runtime.errorExitCode]: number = SPARK_WRONG_SURFACE_EXIT_CODE;

  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** A Spark command was run on a project that has not opted into Spark. */
export class SparkProjectRequiredError extends Data.TaggedError("SparkProjectRequiredError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}
