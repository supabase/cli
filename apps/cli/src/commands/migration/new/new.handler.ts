import { Clock, Effect, FileSystem, Path, Predicate, Stream } from "effect";

import { CommandUX } from "../../../command-internal/command-executor.ts";
import { Stdin } from "../../../shared/runtime/stdin.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { bold } from "../../../command-internal/colors.ts";
import { sanitizeInlineName } from "../../../command-internal/http-errors.ts";
import {
  formatMigrationTimestamp,
  getMigrationPath,
} from "../../../command-internal/migration-file.ts";
import type { MigrationNewFlags } from "./new.command.ts";
import { MigrationNewFileExistsError, MigrationNewWriteError } from "./new.errors.ts";

export const createdMessage = (relativePath: string) =>
  `Created new migration at ${bold(relativePath, process.stdout)}`;

/** Creates and verifies a local migration file, preserving partial SQL if copying stdin fails. */
export const migrationNew = Effect.fn("migration.new")(function* (flags: MigrationNewFlags) {
  const ux = yield* CommandUX;
  const cliSettings = yield* CommandSettings;
  const stdin = yield* Stdin;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* Effect.annotateCurrentSpan({ "migration.stdin_piped": !stdin.isTTY });
  // Migrations live flat in `supabase/migrations`. A separator would create a
  // subdirectory (or, with "..", escape the directory entirely, CWE-22).
  if (/[/\\]/u.test(flags.migrationName)) {
    return yield* new MigrationNewWriteError({
      reason: "invalid-name",
      message: `invalid migration name: "${sanitizeInlineName(flags.migrationName)}" must not contain "/" or "\\"; migrations cannot be nested in subdirectories`,
    });
  }

  const timestamp = formatMigrationTimestamp(yield* Clock.currentTimeMillis);
  const migrationPath = getMigrationPath(path, cliSettings.workdir, timestamp, flags.migrationName);

  yield* fs
    .makeDirectory(path.dirname(migrationPath), { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) => new MigrationNewWriteError({ reason: "io", message: cause.message }),
      ),
    );

  const displayPath = path.relative(cliSettings.workdir, migrationPath);

  // Materializes the empty migration up front rather than relying on an otherwise-unused
  // open handle; exclusive, so a same-second rerun fails instead of truncating the existing file.
  yield* fs.writeFile(migrationPath, new Uint8Array(0), { flag: "wx", mode: 0o644 }).pipe(
    Effect.mapError((cause) =>
      Predicate.isTagged(cause.reason, "AlreadyExists")
        ? new MigrationNewFileExistsError({
            message: `migration file already exists: ${displayPath}`,
            suggestion: "Wait a second, then rerun the command.",
          })
        : new MigrationNewWriteError({
            reason: "io",
            message: `failed to open migration file: ${cause.message}`,
          }),
    ),
  );

  // Keep the piped-stdin copy scoped and chunked so large dumps use constant memory.
  if (!stdin.isTTY) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(migrationPath, { flag: "a" }).pipe(
          Effect.mapError(
            (cause) =>
              new MigrationNewWriteError({
                reason: "io",
                message: `failed to open migration file: ${cause.message}`,
              }),
          ),
        );
        yield* stdin.pipedBytesStream.pipe(
          Stream.runForEach((chunk) => handle.writeAll(chunk)),
          Effect.mapError(
            (cause) =>
              new MigrationNewWriteError({
                reason: "io",
                message: `failed to copy from stdin: ${cause.message}`,
              }),
          ),
          Effect.tapError(() => ux.writeStdoutLine(() => createdMessage(displayPath))),
        );
      }),
    );
  }

  // The command's contract is that the returned path exists when it exits zero, not
  // merely that the write call reported success.
  yield* fs.stat(migrationPath).pipe(
    Effect.mapError(
      (cause) =>
        new MigrationNewWriteError({
          reason: "io",
          message: `failed to verify migration file: ${cause.message}`,
        }),
    ),
  );

  return {
    output: { path: migrationPath, message: "Migration created" as const },
    hookData: { displayPath },
  };
});
