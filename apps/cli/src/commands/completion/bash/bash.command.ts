import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { CompletionNoDescriptionsFlagDef } from "../completion.flags.ts";
import { completionBash } from "./bash.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  noDescriptions: CompletionNoDescriptionsFlagDef,
} as const;
export type CompletionBashFlags = CliCommand.Command.Config.Infer<typeof config>;

export const completionBashCommand = Command.make("bash", config).pipe(
  withSearchHints({
    intents: ["enable tab completion in bash", "install bash autocomplete via bash_completion.d"],
    keywords: [],
  }),
  withSidebar({ title: "Generate bash script" }),
  Command.withDescription(
    "Generate the autocompletion script for the bash shell.\n\n" +
      "This script depends on the 'bash-completion' package.\n" +
      "If it is not installed already, you can install it via your OS's package manager.\n\n" +
      "To load completions in your current shell session:\n\n" +
      "\tsource <(supabase completion bash)\n\n" +
      "To load completions for every new session, execute once:\n\n" +
      "Linux:\n\n" +
      "\tsupabase completion bash > /etc/bash_completion.d/supabase\n\n" +
      "macOS:\n\n" +
      "\tsupabase completion bash > $(brew --prefix)/etc/bash_completion.d/supabase\n\n" +
      "You will need to start a new shell for this setup to take effect.",
  ),
  Command.withShortDescription("Generate the autocompletion script for bash"),
  withPermissions({ operations: [], noApiEffectFlags: ["no-descriptions"] }),
  Command.withHandler((flags) =>
    completionBash(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["completion", "bash"])),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
