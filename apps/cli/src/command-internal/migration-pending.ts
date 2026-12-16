import { bold } from "./colors.ts";
import { migrationVersionFromPath, sortMigrationPathsByVersion } from "./migration-history.ts";

/**
 * The exact error strings so the
 * handler can match them on stderr.
 */
export const ERR_MISSING_REMOTE =
  "Found local migration files to be inserted before the last migration on remote database.";
export const ERR_MISSING_LOCAL =
  "Remote migration versions not found in local migrations directory.";

/**
 * The outcome of comparing local migration files against the remote `schema_migrations`
 * history.
 *
 * - `ok` — `pending` are the local migration paths to apply (those beyond the remote history,
 *   in order).
 * - `missing-local` — remote has versions with no local file. `versions` are the offending
 *   remote versions.
 * - `missing-remote` — local has files ordered before the remote head. `paths` are the
 *   out-of-order local migration paths.
 */
export type PendingMigrations =
  | { readonly kind: "ok"; readonly pending: ReadonlyArray<string> }
  | { readonly kind: "missing-local"; readonly versions: ReadonlyArray<string> }
  | { readonly kind: "missing-remote"; readonly paths: ReadonlyArray<string> };

/**
 * Two-pointer reconciliation of local migration paths vs remote applied versions, comparing
 * versions as strings (`remote == local` / `remote < local`). Both sides must agree on ordering,
 * so `localMigrations` is re-sorted by version.
 */
export function findPendingMigrations(
  localMigrations: ReadonlyArray<string>,
  remoteMigrations: ReadonlyArray<string>,
): PendingMigrations {
  const sortedLocal = sortMigrationPathsByVersion(localMigrations);
  const unapplied: Array<string> = [];
  const missing: Array<string> = [];
  let i = 0;
  let j = 0;
  while (i < remoteMigrations.length && j < sortedLocal.length) {
    const remote = remoteMigrations[i]!;
    const local = migrationVersionFromPath(sortedLocal[j]!);
    if (remote === local) {
      i++;
      j++;
    } else if (remote < local) {
      missing.push(remote);
      i++;
    } else {
      unapplied.push(sortedLocal[j]!);
      j++;
    }
  }
  if (j === sortedLocal.length) {
    missing.push(...remoteMigrations.slice(i));
  }
  if (missing.length > 0) {
    return { kind: "missing-local", versions: missing };
  }
  // Enforce migrations are applied in chronological order by default.
  if (unapplied.length > 0) {
    return { kind: "missing-remote", paths: unapplied };
  }
  return { kind: "ok", pending: sortedLocal.slice(remoteMigrations.length) };
}

/**
 * Computes the `--include-all` pending set when reconciliation reports `missing-remote`: the
 * out-of-order paths first, then the local migrations beyond `remoteCount + diff.length`.
 */
export function includeAllPending(
  localMigrations: ReadonlyArray<string>,
  remoteCount: number,
  diff: ReadonlyArray<string>,
): ReadonlyArray<string> {
  // Slices the same version-ordered list `diff` was taken from — indexing a
  // name-ordered list with a version-ordered offset would skip a pending
  // migration and re-apply an already-applied one.
  const sortedLocal = sortMigrationPathsByVersion(localMigrations);
  return [...diff, ...sortedLocal.slice(remoteCount + diff.length)];
}

export function suggestIgnoreFlag(paths: ReadonlyArray<string>): string {
  return (
    "\nRerun the command with --include-all flag to apply these migrations:\n" +
    `${bold(paths.join("\n"))}\n`
  );
}
