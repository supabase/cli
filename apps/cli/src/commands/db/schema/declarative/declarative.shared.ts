import { Command, Flag } from "effect/cli";
import { withSearchHints } from "../../../../command-search/surface/search-hints.ts";

/** Flag declarations shared by the declarative schema command and leaf telemetry. */
export const dbSchemaDeclarativeSharedFlags = {
  noCache: Flag.Boolean("no-cache").pipe(
    Flag.withDescription("Disable catalog cache and force fresh shadow database setup."),
    Flag.withDefault(false),
  ),
  strictCoverage: Flag.Boolean("strict-coverage").pipe(
    Flag.withDescription(
      "Fail when bundled pg-delta finds schema objects it cannot manage instead of leaving them unmanaged.",
    ),
    Flag.withDefault(false),
  ),
};

/**
 * Base `db schema declarative` group command carrying the shared `--no-cache`/`--strict-coverage`
 * flags, accepted both before and after the `generate`/`sync` subcommand name. Defined without
 * subcommands to avoid an import cycle; leaf handlers import this base directly.
 */
export const dbSchemaDeclarativeSharedBase = Command.make("declarative").pipe(
  withSearchHints({
    intents: [
      "keep the desired database structure in declarative sql files",
      "schema as code workflow",
    ],
    keywords: ["schema as code"],
  }),
  Command.withDescription("Manage declarative database schemas."),
  Command.withShortDescription("Manage declarative database schemas"),
  Command.withSharedFlags(dbSchemaDeclarativeSharedFlags),
);
