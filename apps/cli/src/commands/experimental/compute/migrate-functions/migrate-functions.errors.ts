import { Data } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../../../shared/telemetry/error-actionability.ts";

/**
 * What a refusal asks the user to change: the function names passed, `config.toml`, or the
 * project's files (uncommitted changes, an occupied destination, an import the move would break).
 */
export type ComputeMigrateFunctionsReason = "arguments" | "config" | "project";

/** A migration refused before anything changed, or a step that failed while applying one. */
export class ComputeMigrateFunctionsError extends Data.TaggedError("ComputeMigrateFunctionsError")<{
  readonly detail: string;
  readonly suggestion: string;
  readonly reason: ComputeMigrateFunctionsReason;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    switch (this.reason) {
      case "arguments":
        return actionability.provideFlags;
      case "config":
        return actionability.invalidConfig;
      case "project":
        return actionability.unknown;
    }
  }
}
