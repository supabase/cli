import { Schema } from "effect";
import {
  actionability,
  ErrorActionabilityId,
  statusCodeActionability,
} from "../../shared/telemetry/error-actionability.ts";
export class IssuesHealthUnsupportedError extends Schema.TaggedError<
  IssuesHealthUnsupportedError,
  { readonly brand: unique symbol }
>()("IssuesHealthUnsupportedError", { message: Schema.String }) {
  get [ErrorActionabilityId]() {
    return actionability.invalidInput;
  }
}

export class IssuesOutputFlagUnsupportedError extends Schema.TaggedError<
  IssuesOutputFlagUnsupportedError,
  { readonly brand: unique symbol }
>()("IssuesOutputFlagUnsupportedError", { message: Schema.String }) {
  get [ErrorActionabilityId]() {
    return actionability.invalidInput;
  }
}

export class IssuesHealthAuthorizationError extends Schema.TaggedError<
  IssuesHealthAuthorizationError,
  { readonly brand: unique symbol }
>()("IssuesHealthAuthorizationError", {
  status: Schema.Literals([401, 403]),
  message: Schema.String,
}) {
  get [ErrorActionabilityId]() {
    return statusCodeActionability(this.status);
  }
}

export class IssuesFailOnError extends Schema.TaggedError<
  IssuesFailOnError,
  { readonly brand: unique symbol }
>()("IssuesFailOnError", { message: Schema.String }) {
  get [ErrorActionabilityId]() {
    return actionability.dbFinding;
  }
}

export class IssuesChecksUnavailableError extends Schema.TaggedError<
  IssuesChecksUnavailableError,
  { readonly brand: unique symbol }
>()("IssuesChecksUnavailableError", { message: Schema.String }) {
  get [ErrorActionabilityId]() {
    return actionability.apiStatus;
  }
}
