import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { genTypesCommand } from "./types/types.command.ts";
import { genSigningKeyCommand } from "./signing-key/signing-key.command.ts";
import { genBearerJwtCommand } from "./bearer-jwt/bearer-jwt.command.ts";
import { genKeysCommand } from "./keys/keys.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const genCommand = Command.make("gen").pipe(
  withSearchHints({
    intents: [
      "generate code, types or keys from my project",
      "create typings and signing keys",
      "code generation helpers",
    ],
    keywords: ["codegen"],
  }),
  withSidebar({ category: "generate-types" }),
  Command.withDescription("Run code generation tools."),
  Command.withShortDescription("Run code generation tools"),
  Command.withSubcommands([
    genTypesCommand,
    genSigningKeyCommand,
    genBearerJwtCommand,
    genKeysCommand.pipe(Command.unlisted),
  ]),
);
