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

/**
 * The profile value to save for a profile token: a built-in name as given, or a profile file path
 * made absolute so later commands find it from any folder.
 *
 * A relative path is joined to the working directory without normalizing `..`, which
 * `path.resolve` would collapse lexically: through a symlink, that can name a different file than
 * the one just loaded. On Windows, a drive-relative path (`C:profiles\dev.yaml`) or a path rooted
 * on the current drive (`\profiles\dev.yaml`) has no fixed meaning on its own, so it is resolved
 * against the working directory instead.
 *
 * This must name the same file `loadProfile` just read: it reads the token as given, relative to
 * the working directory. If that read ever switches to `path.resolve`, switch this too.
 */
export const profileValueToSave = (
  path: Path.Path,
  cwd: string,
  token: string,
  isBuiltin: boolean,
): string => {
  if (isBuiltin) return token;
  if (path.sep === "\\" && (/^[A-Za-z]:(?![\\/])/.test(token) || /^[\\/](?![\\/])/.test(token))) {
    return path.resolve(cwd, token);
  }
  return path.isAbsolute(token) ? token : `${cwd}${path.sep}${token}`;
};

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
