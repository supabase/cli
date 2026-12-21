import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import {
  TEST_DB_DESCRIPTION,
  TEST_DB_SHORT,
  runTestDbCommand,
  testDbConfig,
} from "../../../command-internal/test-db.command-handler.ts";
import { testDbRuntimeLayer } from "../../../command-internal/test-db.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

/**
 * `test db` — the visible entry point. Its hidden alias `db test` reuses the same
 * `testDbConfig`/`runTestDbCommand` implementation across two `Command` registrations.
 */
export const testDbCommand = Command.make("db", testDbConfig).pipe(
  withSearchHints({
    intents: [
      "execute my pgTAP database tests",
      "execute sql unit tests against the local database",
    ],
    keywords: ["pgtap", "pg_prove"],
  }),
  withSidebar({ title: "Run tests (pgTAP)" }),
  Command.withDescription(TEST_DB_DESCRIPTION),
  Command.withShortDescription(TEST_DB_SHORT),
  Command.withHandler(runTestDbCommand),
  Command.provide(testDbRuntimeLayer(["test", "db"])),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(testDbConfig),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose({ operations: [], noApiEffectFlags: ["jobs"] }, dbConfig, branchResolution),
  ),
);
