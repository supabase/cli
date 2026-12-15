import { Data } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  CliSuggestionType,
  ErrorActionabilityId,
} from "../../../shared/telemetry/error-actionability.ts";

/**
 * Creating the migrations directory or writing the new migration file failed.
 * Wraps the established `failed to open migration file` / mkdir errors.
 */
export class MigrationNewWriteError extends Data.TaggedError("MigrationNewWriteError")<{
  readonly message: string;
  readonly reason: "invalid-name" | "io";
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.reason === "invalid-name" ? actionability.invalidInput : actionability.permission;
  }
}

/** The generated migration path is already taken; the existing file is left untouched. */
export class MigrationNewFileExistsError extends Data.TaggedError("MigrationNewFileExistsError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return {
      ...actionability.invalidInput,
      has_suggestion: true,
      suggestion_type: CliSuggestionType.RunCommand,
    };
  }
}
