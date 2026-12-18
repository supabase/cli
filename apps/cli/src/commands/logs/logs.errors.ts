import { Schema } from "effect";
import {
  actionability,
  ErrorActionabilityId,
  statusCodeActionability,
} from "../../shared/telemetry/error-actionability.ts";

export class LogsInputError extends Schema.TaggedError<
  LogsInputError,
  { readonly brand: unique symbol }
>()("LogsInputError", {
  message: Schema.String,
}) {
  get [ErrorActionabilityId]() {
    return actionability.invalidInput;
  }
}

export class LogsApiError extends Schema.TaggedError<
  LogsApiError,
  { readonly brand: unique symbol }
>()("LogsApiError", {
  message: Schema.String,
  status: Schema.Finite,
  reason: Schema.optionalKey(Schema.Literals(["response", "query"])),
  retryAfterMs: Schema.optionalKey(Schema.Finite),
}) {
  get [ErrorActionabilityId]() {
    return this.reason === "query"
      ? actionability.invalidInput
      : this.reason === "response"
        ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
        : statusCodeActionability(this.status);
  }
}

export class LogsClipboardError extends Schema.TaggedError<
  LogsClipboardError,
  { readonly brand: unique symbol }
>()("LogsClipboardError", {
  reason: Schema.Literals(["unavailable", "failed", "timeout"]),
  message: Schema.String,
}) {
  get [ErrorActionabilityId]() {
    return this.reason === "unavailable"
      ? actionability.toolNotInstalled
      : actionability.toolFailed;
  }
}
