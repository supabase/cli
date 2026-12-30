import { Effect } from "effect";

import { runMigrationFetch } from "../../../command-internal/migration-fetch-run.ts";
import { resolveTarget } from "../../../command-internal/target/resolve-target.ts";
import type { MigrationFetchFlags } from "./fetch.command.ts";

export const migrationFetch = Effect.fn("migration.fetch")(function* (flags: MigrationFetchFlags) {
  const target = yield* resolveTarget(flags);
  const { files } = yield* runMigrationFetch({ target });
  yield* Effect.annotateCurrentSpan({ "file.count": files.length });
  return { output: { files, message: "Migration history fetched" as const } };
});
