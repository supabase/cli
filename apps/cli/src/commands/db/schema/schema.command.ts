import { Command } from "effect/cli";
import { dbSchemaDeclarativeCommand } from "./declarative/declarative.command.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-search/surface/search-hints.ts";

export const dbSchemaCommand = Command.make("schema").pipe(
  withSearchHints({
    intents: [
      "keep the schema as declarative sql files",
      "define my database structure in schema files instead of migrations",
    ],
    keywords: ["declarative"],
  }),
  Command.withDescription("Manage database schema."),
  Command.withShortDescription("Manage database schema"),
  Command.withSubcommands([dbSchemaDeclarativeCommand]),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
);
