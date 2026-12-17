import { Effect } from "effect";
import { Output } from "../../../../shared/output/output.service.ts";
import { Command, Flag } from "effect/cli";
import { withDeprecated } from "../../../../command-internal/command-access-policy.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackLogs } from "./logs.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Select an existing stack by name, else by ID or unique ID prefix (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
  service: Flag.String("service").pipe(
    Flag.withDescription(
      "Read one service kind, instance ID, or gateway (shared API requests); repeat to select several. Defaults to composition members and gateway.",
    ),
    Flag.atLeast(0),
  ),
  follow: Flag.Boolean("follow").pipe(
    Flag.withAlias("f"),
    Flag.withDescription(
      "After the history, keep streaming new lines until interrupted; requires a running stack.",
    ),
    Flag.withDefault(false),
  ),
  tail: Flag.Int("tail").pipe(
    Flag.filter(
      (tail) => tail >= 0,
      (tail) => `Expected --tail to be 0 or more, got ${tail}`,
    ),
    Flag.withDescription(
      "Number of retained lines to print across the selected services; 0 prints none.",
    ),
    Flag.withDefault(200),
  ),
  since: Flag.String("since").pipe(
    Flag.withDescription(
      "Only print lines since a duration ago (10m, 1h30m), an ISO-8601 time, or start for each service's latest launch.",
    ),
    Flag.optional,
  ),
} as const;

export const stackLogsCommand = Command.make("logs", config).pipe(
  withSearchHints({
    intents: [
      "read a stack's retained service logs, even when stopped",
      "follow one service's output as it streams",
      "see recent lines from a single service",
    ],
    keywords: ["tail", "follow", "stream", "gateway", "history"],
  }),
  Command.withDescription(
    "Deprecated; removed in v4. Use supabase logs instead. Print retained service logs and exit; with --follow, keep streaming new lines. History is readable while the stack is stopped.",
  ),
  Command.withShortDescription("Show managed local stack logs"),
  Command.withExamples([
    {
      command: "supabase stack logs --service database --since 10m",
      description: "Print database lines from the last ten minutes",
    },
    {
      command: "supabase stack logs -f --tail 0",
      description: "Stream only new lines until interrupted",
    },
    {
      command: "supabase stack logs --follow --output-format stream-json",
      description: "Stream history and new lines as structured events",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["stack", "service", "follow", "tail", "since"],
  }),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      yield* (yield* Output).raw(
        "Warning: stack logs is deprecated and will be removed in v4. Use supabase logs instead.\n",
        "stderr",
      );
      yield* stackLogs(flags);
    }).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withDeprecated,
);
