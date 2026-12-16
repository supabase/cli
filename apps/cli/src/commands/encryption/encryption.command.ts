import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { encryptionGetRootKeyCommand } from "./get-root-key/get-root-key.command.ts";
import { encryptionUpdateRootKeyCommand } from "./update-root-key/update-root-key.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const encryptionCommand = Command.make("encryption").pipe(
  withSearchHints({
    intents: [
      "view or change the project's root encryption key",
      "pgsodium root key management",
      "rotate or back up the project's root encryption key",
    ],
    keywords: ["pgsodium"],
  }),
  withSidebar({ category: "encryption" }),
  Command.withDescription("Manage encryption keys of Supabase projects"),
  Command.withShortDescription("Manage encryption keys"),
  Command.withSubcommands([encryptionGetRootKeyCommand, encryptionUpdateRootKeyCommand]),
);
