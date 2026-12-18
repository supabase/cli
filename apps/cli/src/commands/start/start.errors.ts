import { Data } from "effect";
import type { PlatformError } from "effect/PlatformError";

import {
  actionability,
  causeDeclaration,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../shared/telemetry/error-actionability.ts";

/**
 * An explicit `--workdir`/`SUPABASE_WORKDIR` path doesn't exist or isn't a
 * directory. The CLI changes to the resolved workdir unconditionally, before
 * `start`'s own flag validation or handler body run, so a bad explicit
 * workdir must fail here first, before config load or any Docker access.
 */
export class StartWorkdirError extends Data.TaggedError("StartWorkdirError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/** Loading `config.toml` failed for a reason other than the file being absent (malformed TOML). */
export class StartConfigLoadError extends Data.TaggedError("StartConfigLoadError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/**
 * `config.toml` resolved to a value config validation rejects before `start`
 * ever brings up a container — e.g. an `auth.jwt_secret` shorter than 16
 * characters.
 */
export class StartInvalidConfigError extends Data.TaggedError("StartInvalidConfigError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/** A configured bucket's `file_size_limit` exceeds the global `storage.file_size_limit`. */
export class StartBucketFileSizeLimitError extends Data.TaggedError(
  "StartBucketFileSizeLimitError",
)<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/** Studio is enabled and `<workdir>/supabase/snippets` could not be created before bring-up. */
export class StartSnippetsDirectoryError extends Data.TaggedError("StartSnippetsDirectoryError")<{
  readonly message: string;
  readonly cause: PlatformError;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return (
      causeDeclaration(this.cause) ?? {
        ...actionability.unknown,
        fingerprint_suffix: "platform_error",
      }
    );
  }
}
