import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackRestart } from "./restart.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Restart a stack by name, else by ID or unique ID prefix (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
} as const;

export type StackRestartFlags = CliCommand.Command.Config.Infer<typeof config>;

export const stackRestartCommand = Command.make("restart", config).pipe(
  withSearchHints({
    intents: [
      "restart a stack with its previously saved settings",
      "reboot a stack without re-reading project config",
      "bounce the current project's stack",
    ],
    keywords: ["reboot", "bounce", "saved-config"],
  }),
  Command.withDescription(
    "Restart an existing managed local Supabase stack using its saved configuration, including the previous start's service selection and activation policy. Project config changes are not applied.",
  ),
  Command.withShortDescription("Restart a managed local stack"),
  Command.withExamples([
    {
      command: "supabase stack restart",
      description: "Restart the current project stack",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["stack"] }),
  Command.withHandler((flags) =>
    stackRestart(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
