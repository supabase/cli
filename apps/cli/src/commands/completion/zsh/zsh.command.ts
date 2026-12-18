import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { CompletionNoDescriptionsFlagDef } from "../completion.flags.ts";
import { completionZsh } from "./zsh.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  noDescriptions: CompletionNoDescriptionsFlagDef,
} as const;
export type CompletionZshFlags = CliCommand.Command.Config.Infer<typeof config>;

export const completionZshCommand = Command.make("zsh", config).pipe(
  withSearchHints({
    intents: ["enable tab completion in zsh", "add autocomplete to .zshrc"],
    keywords: ["zshrc", "macos"],
  }),
  withSidebar({ title: "Generate zsh script" }),
  Command.withDescription(
    "Generate the autocompletion script for the zsh shell.\n\n" +
      "If shell completion is not already enabled in your environment you will need\n" +
      "to enable it.  You can execute the following once:\n\n" +
      '\techo "autoload -U compinit; compinit" >> ~/.zshrc\n\n' +
      "To load completions in your current shell session:\n\n" +
      "\tsource <(supabase completion zsh)\n\n" +
      "To load completions for every new session, execute once:\n\n" +
      "Linux:\n\n" +
      '\tsupabase completion zsh > "${fpath[1]}/_supabase"\n\n' +
      "macOS:\n\n" +
      "\tsupabase completion zsh > $(brew --prefix)/share/zsh/site-functions/_supabase\n\n" +
      "You will need to start a new shell for this setup to take effect.",
  ),
  Command.withShortDescription("Generate the autocompletion script for zsh"),
  withPermissions({ operations: [], noApiEffectFlags: ["no-descriptions"] }),
  Command.withHandler((flags) =>
    completionZsh(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["completion", "zsh"])),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
