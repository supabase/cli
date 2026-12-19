import { Data, Effect, FileSystem, Path } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/**
 * Helpers for the saved profile file under the global Supabase home. It holds the profile value:
 * a built-in name, or a profile file path. Current logins save paths as absolute; files saved by
 * older versions can hold relative paths, which load relative to the working directory.
 *
 * `login` writes this file (on success, when a profile was explicitly set) so a
 * later command run without `--profile` / `SUPABASE_PROFILE` resolves the same
 * profile; `CommandSettings` reads it as the lowest-precedence profile source.
 */

/** Raised when saving the profile value fails — fails `login` outright,
 * blocking subsequent CI commands that rely on the persisted profile. */
export class ProfileSaveError extends Data.TaggedError("ProfileSaveError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.permission;
  }
}

/** Writes the profile value (a built-in name or an absolute profile file path). Fatal on failure. */
export const saveProfileName = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  profilePath: string,
  name: string,
): Effect.Effect<void, ProfileSaveError> =>
  Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(profilePath), { recursive: true });
    yield* fs.writeFileString(profilePath, name);
  }).pipe(
    Effect.mapError(
      (error) => new ProfileSaveError({ message: `failed to save profile: ${error.message}` }),
    ),
  );
