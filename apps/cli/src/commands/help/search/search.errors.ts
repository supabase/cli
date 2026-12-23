import { Schema } from "effect";

import {
  actionability,
  ErrorActionabilityId,
} from "../../../shared/telemetry/error-actionability.ts";

export const HELP_SEARCH_MIN_LIMIT = 1;
export const HELP_SEARCH_MAX_LIMIT = 10;

export class HelpSearchLimitError extends Schema.TaggedError<
  HelpSearchLimitError,
  { readonly brand: unique symbol }
>()("HelpSearchLimitError", {
  message: Schema.String,
  suggestion: Schema.String,
}) {
  get [ErrorActionabilityId]() {
    return actionability.invalidInput;
  }
}

export class HelpSearchOutputFlagUnsupportedError extends Schema.TaggedError<
  HelpSearchOutputFlagUnsupportedError,
  { readonly brand: unique symbol }
>()("HelpSearchOutputFlagUnsupportedError", {
  message: Schema.String,
}) {
  get [ErrorActionabilityId]() {
    return actionability.invalidInput;
  }
}
