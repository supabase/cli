import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { networkBansGetCommand } from "./get/get.command.ts";
import { networkBansRemoveCommand } from "./remove/remove.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const networkBansCommand = Command.make("network-bans").pipe(
  withSearchHints({
    intents: [
      "see which IP addresses are blocked from my database",
      "fix being locked out of the database after failed passwords",
      "view or lift automatic IP blocks",
    ],
    keywords: ["banned ip", "blocked ip", "locked out"],
  }),
  withSidebar({ category: "network-bans" }),
  Command.withDescription("Manage network bans."),
  Command.withShortDescription("Manage network bans"),
  Command.withSubcommands([networkBansGetCommand, networkBansRemoveCommand]),
);
