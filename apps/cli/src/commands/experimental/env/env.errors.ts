import { Data } from "effect";

import type { PlanGateEntitlement } from "../../../shared/output/normalize-error.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
  statusCodeActionability,
} from "../../../shared/telemetry/error-actionability.ts";

export class EnvSetNetworkError extends Data.TaggedError("EnvSetNetworkError")<{
  readonly message: string;
  readonly decode?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

export class EnvSetUnexpectedStatusError extends Data.TaggedError("EnvSetUnexpectedStatusError")<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
  readonly entitlement?: PlanGateEntitlement;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

/** A secret value was passed as an argument, where it would land in shell history. */
export class EnvSetSecretArgumentError extends Data.TaggedError("EnvSetSecretArgumentError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** The name or value fails the API's rules; the message never includes the value. */
export class EnvSetInputError extends Data.TaggedError("EnvSetInputError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** The environments API is behind a flag that is off for this organization or project. */
export class EnvNotEnabledError extends Data.TaggedError("EnvNotEnabledError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.permission;
  }
}

/** The target is a branch; environments belong to its parent project. */
export class EnvRootProjectRequiredError extends Data.TaggedError("EnvRootProjectRequiredError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** The token or role lacks the permission, or the OAuth app the scope, that the request needs. */
export class EnvPermissionDeniedError extends Data.TaggedError("EnvPermissionDeniedError")<{
  readonly message: string;
  readonly suggestion: string;
  readonly missingPermissions: ReadonlyArray<string>;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.permission;
  }
}

export class EnvListNetworkError extends Data.TaggedError("EnvListNetworkError")<{
  readonly message: string;
  readonly decode?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

export class EnvListUnexpectedStatusError extends Data.TaggedError("EnvListUnexpectedStatusError")<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
  readonly entitlement?: PlanGateEntitlement;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

export class EnvListOutputFlagUnsupportedError extends Data.TaggedError(
  "EnvListOutputFlagUnsupportedError",
)<{ readonly message: string }> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

export class EnvSetOutputFlagUnsupportedError extends Data.TaggedError(
  "EnvSetOutputFlagUnsupportedError",
)<{ readonly message: string }> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

export class EnvUnsetNetworkError extends Data.TaggedError("EnvUnsetNetworkError")<{
  readonly message: string;
  readonly decode?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

export class EnvUnsetUnexpectedStatusError extends Data.TaggedError(
  "EnvUnsetUnexpectedStatusError",
)<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
  readonly entitlement?: PlanGateEntitlement;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

/** No secret or variable has the name in the environment. */
export class EnvUnsetNotFoundError extends Data.TaggedError("EnvUnsetNotFoundError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

export class EnvUnsetOutputFlagUnsupportedError extends Data.TaggedError(
  "EnvUnsetOutputFlagUnsupportedError",
)<{ readonly message: string }> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** The name fails the API's rules. */
export class EnvUnsetInputError extends Data.TaggedError("EnvUnsetInputError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}
