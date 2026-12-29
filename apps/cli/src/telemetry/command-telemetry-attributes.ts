import { Context, Effect } from "effect";
import type { CliErrorActionability } from "../shared/telemetry/error-actionability.ts";
import type { StackRuntime } from "../command-internal/stack-runtime.ts";
import type { ServeEndReason } from "../shared/functions/serve.ts";
import {
  PropConfigFormat,
  PropConfigKey,
  PropConvertMovedCommentCount,
  PropConvertReason,
  PropConvertTarget,
  PropEdgeRuntimeExitCode,
  PropOrioleDb,
  PropSearchConfident,
  PropSearchResultCount,
  PropServeEndReason,
  PropSkillTopic,
  PropStackRuntime,
} from "../shared/telemetry/event-catalog.ts";

export const CONVERT_REASONS = [
  "editor",
  "third-party-tool",
  "older-cli",
  "ci-or-deploy",
  "ai-agent",
  "preference",
  "other",
] as const;

export type ConvertReason = (typeof CONVERT_REASONS)[number];

export interface TargetGroups {
  readonly project: string;
  readonly organization?: string;
}

/** Properties that code below a command handler adds to its `cli_command_executed` event. */
export interface CommandTelemetryAttributeValues {
  readonly processControlledFailure?: CliErrorActionability;
  /** Sent as the groups of the post-run events, never as a property. */
  readonly targetGroups?: TargetGroups;
  readonly [PropConvertTarget]?: "toml" | "jsonc";
  readonly [PropConvertReason]?: ConvertReason;
  readonly [PropConvertMovedCommentCount]?: number;
  readonly [PropConfigKey]?: string;
  readonly [PropConfigFormat]?: "toml" | "json" | "jsonc";
  readonly [PropOrioleDb]?: boolean;
  readonly [PropStackRuntime]?: StackRuntime;
  readonly [PropServeEndReason]?: ServeEndReason;
  readonly [PropEdgeRuntimeExitCode]?: number;
  readonly [PropSkillTopic]?: string;
  readonly [PropSearchResultCount]?: number;
  readonly [PropSearchConfident]?: boolean;
}

type SuccessAttributes = CommandTelemetryAttributeValues & {
  readonly processControlledFailure?: never;
  readonly targetGroups?: never;
  readonly [PropConfigKey]?: never;
};

type RecordAttributes =
  | [values: CommandTelemetryAttributeValues]
  | [values: SuccessAttributes, options: { readonly when: "success" }];

/** Command-scoped attribute sink; `withCommandTelemetry` provides one, otherwise records are dropped. */
export const CommandTelemetryAttributes = Context.Reference<{
  readonly record: (...args: RecordAttributes) => Effect.Effect<void>;
}>("supabase/cli/CommandTelemetryAttributes", {
  defaultValue: () => ({ record: () => Effect.void }),
});

/**
 * Records attributes on `cli_command_executed`. Success-only values override immediate
 * values only when the command Effect succeeds, regardless of the process exit code.
 */
export const recordCommandTelemetry = (...args: RecordAttributes): Effect.Effect<void> =>
  Effect.gen(function* () {
    const attributes = yield* CommandTelemetryAttributes;
    yield* attributes.record(...args);
  });
