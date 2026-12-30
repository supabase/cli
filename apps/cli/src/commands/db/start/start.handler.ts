import { Effect, Option } from "effect";

import { startLocalDatabase } from "../../../command-internal/db-bootstrap/start-local-database.ts";
import { stackEnsurePostgresOnlyStarted } from "../../../command-internal/stack-local-database.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import { rejectStackSelectorOnLegacy } from "../../../command-internal/stack-target.ts";
import { DbStartFromBackupUnsupportedError } from "./start.errors.ts";
import type { DbStartFlags } from "./start.command.ts";

const started = (status: "started" | "already-running", warning?: string) => ({
  output: {
    status,
    message:
      status === "already-running"
        ? "Postgres database is already running."
        : "Started local database.",
  },
  warning,
});

export const dbStart = Effect.fn("db.start")(function* (flags: DbStartFlags) {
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
    return started(status, warning);
  }
  const result = yield* startLocalDatabase(fromBackup);
  return started(result.status);
});
