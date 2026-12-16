import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { functionsListCommand } from "./list/list.command.ts";
import { functionsDeleteCommand } from "./delete/delete.command.ts";
import { functionsDownloadCommand } from "./download/download.command.ts";
import { functionsDeployCommand } from "./deploy/deploy.command.ts";
import { functionsNewCommand } from "./new/new.command.ts";
import { functionsServeCommand } from "./serve/serve.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const functionsCommand = Command.make("functions").pipe(
  withSearchHints({
    intents: [
      "work with serverless edge functions",
      "build, serve and deploy backend functions",
      "server-side typescript functions",
    ],
    keywords: ["edge function", "deno", "serverless"],
  }),
  withSidebar({ category: "edge-functions", title: "Manage edge functions" }),
  Command.withDescription("Manage Supabase Edge functions."),
  Command.withShortDescription("Manage Supabase Edge functions"),
  Command.withSubcommands([
    functionsListCommand,
    functionsDeleteCommand,
    functionsDownloadCommand,
    functionsDeployCommand,
    functionsNewCommand,
    functionsServeCommand,
  ]),
);
