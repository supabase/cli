import { Data } from "effect";

import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/**
 * The committed command search surface could not be loaded or does not match its schema. That
 * means a corrupt build, not something a user did, so the message names where the problem is and
 * never what the data says.
 */
export class SearchIndexLoadError extends Data.TaggedError("SearchIndexLoadError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.impossibleState;
  }
}
