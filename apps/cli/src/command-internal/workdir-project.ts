import { findCliProjectPaths } from "@supabase/config/effect/io";
import { Data, Effect } from "effect";

import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { escapeControlCharacters } from "../shared/output/escape-control-characters.ts";
import { configParseCauseMessage } from "../shared/output/normalize-error.ts";
import { sanitizeInlineName } from "./http-errors.ts";

/** Names the config file that failed to parse by its absolute path, so a file found in a parent directory is still locatable. */
export function describeConfigParseError(error: {
  readonly path: string;
  readonly cause: unknown;
}): string {
  return `failed to parse ${escapeControlCharacters(error.path)}: ${configParseCauseMessage(error.cause)}`;
}

/**
 * Shared "no project here" message for JSON-capable config loads (`config diff/push/pull`,
 * `gen types`, `storage ls|mv|rm|cp`, `seed buckets`).
 *
 * A defaulted workdir suggests `supabase init`, since the ancestor walk-up already searched up to
 * the filesystem root, and names the directory the search started from. An explicit
 * `--workdir`/`SUPABASE_WORKDIR` never climbs, so it names the resolved path instead of suggesting
 * `init`.
 */
export function missingProjectConfigMessage(input: {
  readonly workdir: string;
  readonly explicitWorkdir: boolean;
}): string {
  if (!input.explicitWorkdir) {
    return `failed to read supabase/config.toml, config.json or config.jsonc in ${sanitizeInlineName(input.workdir)} or any parent directory: file not found. Run \`supabase init\` to create one.`;
  }
  return `failed to read supabase/config.toml, config.json or config.jsonc in ${sanitizeInlineName(input.workdir)}: file not found. --workdir/SUPABASE_WORKDIR is used exactly as given and no ancestor directory is searched, so it must name the directory that contains your supabase/ folder.`;
}

/**
 * As {@link missingProjectConfigMessage}, but appends a "Did you mean --workdir <ancestor>?" hint
 * when an ancestor directory holds a project.
 *
 * Only searches ancestors for an explicit workdir; a defaulted workdir already searched them all
 * while resolving itself.
 */
export const missingProjectConfigMessageEffect = Effect.fnUntraced(function* (cliSettings: {
  readonly workdir: string;
  readonly explicitWorkdir: boolean;
}) {
  const base = missingProjectConfigMessage(cliSettings);
  if (!cliSettings.explicitWorkdir) {
    return base;
  }
  const ancestor = yield* findCliProjectPaths(cliSettings.workdir, { search: true });
  return ancestor === null
    ? base
    : `${base} Did you mean --workdir ${sanitizeInlineName(ancestor.projectRoot)}?`;
});

/**
 * Raised by {@link requireExplicitWorkdirProject} when an explicit
 * `--workdir`/`SUPABASE_WORKDIR` names a directory with no
 * `supabase/config.toml`/`config.json` of its own. Callers map this into
 * their own command-specific error type.
 */
class WorkdirProjectMissingError extends Data.TaggedError("WorkdirProjectMissingError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/**
 * Fails when an explicit `--workdir`/`SUPABASE_WORKDIR` holds no project; a no-op for a defaulted
 * workdir.
 *
 * Valid for any caller that loads config through the resolved config, which probes `config.json` and
 * `config.toml` alike.
 */
export const requireExplicitWorkdirProject = Effect.fnUntraced(function* (cliSettings: {
  readonly workdir: string;
  readonly explicitWorkdir: boolean;
}) {
  if (!cliSettings.explicitWorkdir) {
    return;
  }
  const paths = yield* findCliProjectPaths(cliSettings.workdir, { search: false });
  if (paths === null) {
    return yield* new WorkdirProjectMissingError({
      message: yield* missingProjectConfigMessageEffect(cliSettings),
    });
  }
});
