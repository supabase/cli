import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { encodeHtmlSafeJsonIndented } from "../../command-internal/html-safe-json.ts";
import { renderLogsSources } from "./logs.display.ts";
import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { OptionalSubcommand } from "../../shared/output/optional-subcommand-usage.ts";
import { Layer, Schema, type Effect } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withOutputFlagPolicy } from "../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { LogsInputError } from "./logs.errors.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../command-internal/command-permissions/model.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { lazyManagementApiRuntimeLayer } from "../../command-internal/management-api-runtime.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import { stackTargetResolverLayer, stackApiLayer } from "../../command-internal/stack-target.ts";
import { logsTerminalLayer } from "./logs.browser.ts";
import { logsClipboardLayer } from "./logs.clipboard.ts";
import { logs, logsSources } from "./logs.handler.ts";

const stackFlags = {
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
const config = {
  ...targetFlags({ subject: "log source", dbUrl: false }),
  ...stackFlags,
  service: Flag.String("service").pipe(
    Flag.withDescription("Service selector; repeat for multiple services. See logs sources."),
    Flag.atLeast(0),
  ),
  resource: Flag.String("resource").pipe(
    Flag.withDescription("Compute name or function ID remotely, or a local instance ID."),
    Flag.optional,
  ),
  kind: Flag.Literals("kind", ["app", "requests", "builds"]).pipe(
    Flag.withDescription("Compute stream; requires --service compute."),
    Flag.optional,
  ),
  level: Flag.Literals("level", [
    "error",
    "warn",
    "warning",
    "info",
    "debug",
    "log",
    "notice",
  ]).pipe(Flag.withDescription("Severity filter; repeat for several levels."), Flag.atLeast(0)),
  search: Flag.String("search").pipe(
    Flag.withDescription("Case-insensitive message substring (hosted only)."),
    Flag.optional,
  ),
  since: Flag.String("since").pipe(
    Flag.withDescription(
      "Duration or UTC timestamp; defaults to 1h. Local stacks also accept start.",
    ),
    Flag.optional,
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription("Start at a UTC timestamp ending in Z."),
    Flag.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription("Initial end at a UTC timestamp ending in Z. L advances to now."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription(
      "Initial filtered history count (maximum 1000). SQL controls its own LIMIT.",
    ),
    Flag.filter(
      (value) => value >= 1 && value <= 1000,
      () => "--limit must be between 1 and 1000.",
    ),
    Flag.withDefault(100),
  ),
  sql: Flag.String("sql").pipe(
    Flag.withDescription("Custom hosted log SQL; requires --remote. L reruns the query."),
    Flag.optional,
  ),
  file: Flag.String("file").pipe(
    Flag.withDescription("Read custom hosted log SQL from a file; use - to read stdin."),
    Flag.optional,
  ),
};
const sourcesConfig = {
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
      return format === "text" ? renderLogsSources(rows, detail, width) : undefined;
    },
  },
};

const readPermissions = (flags: ReadonlyArray<string>) =>
  compose(
    {
      operations: [
        {
          operationId: "v1-get-project-logs",
          kind: "required",
          context: "the hosted target is selected",
        },
      ],
      noApiEffectFlags: [...flags],
    },
    projectRefPicker,
    linkedProjectCache,
    branchResolution,
  );

const logsReadFlags = [
  "stack",
  "stack-id",
  "service",
  "resource",
  "kind",
  "level",
  "search",
  "since",
  "from",
  "to",
  "limit",
  "sql",
  "file",
];

export const logsCommandFor = () =>
  Command.make("logs", config).pipe(
    withSidebar({ category: "logs", title: "Browse local or hosted logs" }),
    Command.annotate(OptionalSubcommand, true),
    Command.withDescription(
      "Browse local or hosted logs. Arrows select, Enter details, C copies, L loads more logs, and q quits. Custom SQL uses L to rerun. Pipes and machine output read once. Explicit --output-format text disables the viewer. Use --output-format json|stream-json for structured output; -o/--output is unsupported.",
    ),
    Command.withExamples([
      {
        command: "supabase logs --remote --service postgres --level error --since 30m",
        description: "Browse hosted Postgres errors",
      },
      {
        command:
          'supabase logs --remote --service auth --search "invalid token" --output-format text',
        description: "Read plain text once",
      },
      {
        command: "supabase logs --remote --service postgres --output-format json",
        description: "Export full records as JSON",
      },
      {
        command: "cat errors.sql | supabase logs --remote --file - --output-format json",
        description: "Query hosted logs with SQL from stdin",
      },
    ]),
    withPermissions(readPermissions(logsReadFlags)),
    Command.withHandler((flags) =>
      logs(flags).pipe(
        withCommandTelemetry({ flags, config, outputFormats: GLOBAL_OUTPUT_FORMATS }),
        withJsonErrorHandling,
      ),
    ),
    Command.provide(logsTerminalLayer),
    Command.provide(logsClipboardLayer),
    Command.provide(stdinLayer),
    Command.provide(stackTargetResolverLayer.pipe(Layer.provideMerge(stackApiLayer))),
    Command.provide(
      lazyManagementApiRuntimeLayer(["logs"]).pipe(Layer.provide(identityStitchLayer)),
    ),
    withTargetPolicy({
      group: "selectable",
      consent: "none",
      consentExemptReason: "Reads logs without mutating the selected target.",
    }),
    Command.withSubcommands([
      Command.make("sources", sourcesConfig).pipe(
        withSidebar({ title: "List supported log sources and filters" }),
        Command.withDescription(
          "List supported sources and filters. Hosted entries describe capabilities and do not imply that rows exist. Local entries list retained stack instances. Use --output-format json|stream-json for structured output; -o/--output is unsupported.",
        ),
        withPermissions(
          compose(
            { operations: [], noApiEffectFlags: logsReadFlags },
            projectRefPicker,
            branchResolution,
          ),
        ),
        withManagedHandler({
          ...logsSourcesDelivery,
          runtime: {
            required: stackTargetResolverLayer.pipe(Layer.provideMerge(stackApiLayer)),
            completion: lazyManagementApiRuntimeLayer(["logs", "sources"]).pipe(
              Layer.provide(identityStitchLayer),
            ),
          },
        }),
        withOutputFlagPolicy({
          unsupported: () =>
            new LogsInputError({ message: unsupportedOutputFlagMessage("logs sources") }),
        }),
        withTargetPolicy({
          group: "selectable",
          consent: "none",
          consentExemptReason: "Lists log capabilities without mutating the selected target.",
        }),
      ),
    ]),
  );
