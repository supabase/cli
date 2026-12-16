import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { networkRestrictionsGetCommand } from "./get/get.command.ts";
import { networkRestrictionsUpdateCommand } from "./update/update.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const networkRestrictionsCommand = Command.make("network-restrictions").pipe(
  withSearchHints({
    intents: [
      "limit database access to specific IP ranges",
      "set an IP allow list for my project",
      "lock down which networks can connect to Postgres",
    ],
    keywords: ["allowlist", "whitelist", "cidr", "ip allow list"],
  }),
  withSidebar({ category: "network-restrictions" }),
  Command.withDescription("Manage network restrictions."),
  Command.withShortDescription("Manage network restrictions"),
  Command.withSubcommands([networkRestrictionsGetCommand, networkRestrictionsUpdateCommand]),
);
