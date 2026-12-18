import { Effect, Option, Ref } from "effect";

import { Output } from "../../../shared/output/output.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { startLocalDatabase } from "../../../command-internal/db-bootstrap/start-local-database.ts";
import { stackEnsurePostgresOnlyStarted } from "../../../command-internal/stack-local-database.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import { rejectStackSelectorOnLegacy } from "../../../command-internal/stack-target.ts";
import {
  MigrationChecksDeferral,
  MigrationChecksReplayReport,
  type MigrationChecksBlockedError,
  type MigrationChecksReport,
} from "../../../command-internal/migration-checks.ts";
import { DbStartFromBackupUnsupportedError } from "./start.errors.ts";
import type { DbStartFlags } from "./start.command.ts";

/**
 * `supabase db start` — start the local Postgres database. Fully native: the bring-up
 * sequence is the shared `startLocalDatabase` helper, also used by `db schema declarative`'s
 * `ensureLocalDatabaseStarted`. This handler only adds the output-format-aware terminal
 * message and telemetry flush. Unlike `supabase start`, it has no status table, no
 * `cli_stack_started` event, and no `--exclude`/`--ignore-health-check` flags.
 *
 * When `[experimental.stack] enabled` is on, this command starts a postgres-only project stack
 * instead of Compose. `--from-backup` is refused on the stack path.
 */
export const dbStart = Effect.fn("db.start")(function* (flags: DbStartFlags) {
  const output = yield* Output;
  const telemetryState = yield* TelemetryState;

  const checksReport = yield* Ref.make(Option.none<MigrationChecksReport>());
  // A failed end-state check leaves the database running, so seeding still runs and the failure
  // is raised afterwards; a retry would otherwise take the already-running path and never seed.
  const deferredChecks = yield* Ref.make(Option.none<MigrationChecksBlockedError>());
  const failIfChecksBlocked = Effect.gen(function* () {
    const blocked = yield* Ref.get(deferredChecks);
    if (Option.isSome(blocked)) return yield* blocked.value;
  });
  const started = Effect.gen(function* () {
    const report = yield* Ref.get(checksReport);
    yield* output.success("Started local database.", {
      status: "started",
      ...(Option.isSome(report) ? { checks: report.value } : {}),
    });
  });

  const body = Effect.gen(function* () {
    yield* rejectStackSelectorOnLegacy;
    const backend = yield* currentStackBackend;
    const fromBackup = Option.getOrUndefined(flags.fromBackup);
    yield* Effect.annotateCurrentSpan({
      "stack.backend": backend.kind,
      "db.start.from_backup": fromBackup !== undefined && fromBackup.length > 0,
    });
    if (backend.kind === "stack") {
      if (fromBackup !== undefined && fromBackup.length > 0) {
        return yield* new DbStartFromBackupUnsupportedError({
          message: "db start --from-backup is not supported when the stack backend is enabled.",
          suggestion:
            "Omit --from-backup, or disable [experimental.stack] enabled to restore a Compose backup.",
        });
      }
      const { status, warning } = yield* stackEnsurePostgresOnlyStarted({ createSelected: true });
      if (status === "already-running") {
        if (output.format === "text") {
          yield* output.raw("Postgres database is already running.\n", "stderr");
        } else {
          yield* output.success("Postgres database is already running.", {
            status: "already-running",
          });
        }
      }
      if (warning !== undefined) yield* output.warn(warning);
      if (status !== "already-running") {
        yield* failIfChecksBlocked;
        if (output.format !== "text") yield* started;
      }
      return;
    }

    const result = yield* startLocalDatabase(fromBackup);

    if (result.status === "already-running") {
      if (output.format === "text") {
        yield* output.raw("Postgres database is already running.\n", "stderr");
      } else {
        yield* output.success("Postgres database is already running.", {
          status: "already-running",
        });
      }
      return;
    }

    yield* failIfChecksBlocked;
    if (output.format !== "text") yield* started;
  }).pipe(
    Effect.provideService(MigrationChecksDeferral, deferredChecks),
    Effect.provideService(MigrationChecksReplayReport, checksReport),
  );

  // db start is local-only — no project ref, so no linked-project cache write.
  // Telemetry still flushes on success and failure.
  yield* body.pipe(Effect.ensuring(telemetryState.flush));
});
