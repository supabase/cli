import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { aiToolLayer } from "../../../shared/telemetry/ai-tool.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { commandFeedbackClientLayer, feedbackCliConfigLayer } from "../feedback.layers.ts";
import { FEEDBACK_OUTPUT_FORMATS } from "../feedback-output.ts";
import { feedbackAdd } from "./add.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  message: Argument.String("message").pipe(
    Argument.withDescription(
      "Freeform feedback. Bare words are joined with spaces. 1000 character limit.",
    ),
    Argument.variadic(),
  ),
  projectRef: Flag.String("project-ref").pipe(
    Flag.withDescription(
      "Project ref to attribute the feedback to (defaults to SUPABASE_PROJECT_ID, then the linked project).",
    ),
    Flag.optional,
  ),
} as const;

export type FeedbackAddArgs = CliCommand.Command.Config.Infer<typeof config>;

// Exported so integration tests can drive the exact wiring `Command.withHandler`
// uses below, instead of re-asserting the generic instrumentation mechanism.
export const feedbackAddHandler = (args: FeedbackAddArgs) =>
  feedbackAdd(args).pipe(
    // The message is a positional (structurally excluded from telemetry) and
    // `--project-ref` is a plain string flag, so its value is redacted — the
    // same treatment as `feedback delete`. Feedback's own `-o` enum is
    // `pretty|json` (see feedback-output.ts).
    withCommandTelemetry({ flags: args, outputFormats: FEEDBACK_OUTPUT_FORMATS }),
    withJsonErrorHandling,
  );

export const feedbackAddCommand = Command.make("add", config).pipe(
  withSearchHints({
    intents: [
      "send a one-line note about the CLI to Supabase",
      "report a papercut or annoyance in the CLI",
      "give a quick suggestion from the terminal",
    ],
    keywords: ["papercut", "suggestion"],
  }),
  withSidebar({ title: "Send feedback" }),
  Command.withDescription("Send quick feedback about the Supabase CLI to the Supabase team."),
  Command.withShortDescription("Send feedback to the Supabase team"),
  Command.withExamples([
    {
      command:
        'supabase feedback add "when I run multiple stacks in parallel I get port conflicts"',
      description: "Send quick feedback about a papercut in one line",
    },
    {
      command: 'supabase feedback add -- "--yes should be the default in CI"',
      description: "Use -- when the message starts with a dash",
    },
    {
      command: 'supabase feedback add --project-ref abcdefghijklmnopqrst "branching is slow here"',
      description: "Attribute the feedback to a project from an unlinked directory",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["project-ref"] }),
  Command.withHandler(feedbackAddHandler),
  Command.provide(commandRuntimeLayer(["feedback", "add"])),
  Command.provide(telemetryStateLayer),
  Command.provide(stdinLayer),
  Command.provide(aiToolLayer),
  // `Layer.provide` does not share to siblings: the handler and the feedback
  // client each get their own cli-config provision.
  Command.provide(commandFeedbackClientLayer),
  Command.provide(feedbackCliConfigLayer),
  withTargetPolicy({
    group: "account",
    consent: "none",
    consentExemptReason: "sending the message is the command's whole purpose",
  }),
  withImpact("write"),
);
