import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { testDbCommand } from "./db/db.command.ts";
import { testNewCommand } from "./new/new.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const testCommand = Command.make("test").pipe(
  withSearchHints({
    intents: [
      "check my database with automated tests on the local stack",
      "check my database with unit tests",
    ],
    keywords: ["pgtap", "unit tests"],
  }),
  withSidebar({ category: "testing", title: "Run tests" }),
  Command.withDescription("Run tests on local Supabase containers."),
  Command.withShortDescription("Run tests on local Supabase containers"),
  Command.withSubcommands([testDbCommand, testNewCommand]),
);
