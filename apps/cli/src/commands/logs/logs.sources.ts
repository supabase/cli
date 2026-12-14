import { Schema, type Effect } from "effect";
import { Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import type { V3ResultEncodeContext } from "../../command-internal/command-executor.ts";
import { encodeHtmlSafeJsonIndented } from "../../command-internal/html-safe-json.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";
import { renderLogsSources } from "./logs.display.ts";
import { logsSources } from "./logs.handler.ts";

export const stackFlags = {
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Select a local stack by name, else by ID or unique ID prefix (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
  // Hidden: the deprecated alias of --stack that `logs` shipped with; the handler prints the deprecation line.
  stackId: Flag.String("stack-id").pipe(
    Flag.withDescription("Deprecated: use --stack."),
    Flag.withHidden,
    Flag.optional,
  ),
};
export const sourcesConfig = {
  ...targetFlags({ subject: "log source", dbUrl: false }),
  ...stackFlags,
  service: Flag.String("service").pipe(
    Flag.withDescription("Describe one service."),
    Flag.optional,
  ),
};

export type LogsSourcesFlags = CliCommand.Command.Config.Infer<typeof sourcesConfig>;

export const logsSourcesDelivery = {
  config: sourcesConfig,
  handler: (flags: LogsSourcesFlags) => logsSources(flags),
  output: Schema.Array(Schema.JsonObject),
  hooks: {
    onV3ResultEncode: (
      { output: rows, hookData: { detail, width } }: Effect.Success<ReturnType<typeof logsSources>>,
      { format }: V3ResultEncodeContext,
    ) => {
      if (format === "json") return encodeHtmlSafeJsonIndented(rows);
      return width === undefined ? undefined : renderLogsSources(rows, detail, width);
    },
  },
};
