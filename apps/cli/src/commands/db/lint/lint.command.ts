import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { parseSchemaFlags } from "../../../command-internal/schema-flags.ts";
import { encodeLintResults, LintResultSchema, parseLintIgnoreRule } from "./lint.format.ts";
import { dbLint } from "./lint.handler.ts";
import { dbLintRuntime } from "./lint.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  schema: Flag.String("schema").pipe(
    Flag.withAlias("s"),
    Flag.withDescription("Comma separated list of schema to include."),
    Flag.atLeast(0),
    Flag.mapTryCatch(
      (rawValues) => parseSchemaFlags(rawValues),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  level: Flag.Literals("level", ["warning", "error"] as const).pipe(
    Flag.withDescription("Error level to emit."),
    Flag.annotate(FlagDocumentation, { defaultValue: "warning" }),
    Flag.optional,
  ),
  ignore: Flag.String("ignore").pipe(
    Flag.withDescription(
      "Ignore issues with this SQLSTATE. Use `<sqlstate>:<text>` to ignore only issues whose message contains the text. Repeat `--ignore` to add more rules. With any rule set, each function is checked past its first error, so more issues can be reported.",
    ),
    Flag.filterMap(
      parseLintIgnoreRule,
      () => "a five-character SQLSTATE such as 42P01, optionally followed by :<text>",
    ),
    Flag.atLeast(0),
  ),
  failOn: Flag.Literals("fail-on", ["none", "warning", "error"] as const).pipe(
    Flag.withDescription("Error level to exit with non-zero status."),
    Flag.annotate(FlagDocumentation, { defaultValue: "none" }),
    Flag.optional,
  ),
} as const;

export type DbLintFlags = CliCommand.Command.Config.Infer<typeof config>;

type DbLintReport = Effect.Success<ReturnType<typeof dbLint>>;

export const dbLintDeclaration = {
  config,
  output: Schema.Struct({
    results: Schema.Array(LintResultSchema),
    message: Schema.Literal("db lint"),
  }),
  handler: dbLint,
  hooks: {
    onResultReady: (
      { output: { results }, hookData }: DbLintReport,
      { ux }: ResultReadyContext,
    ) => {
      if (hookData.rawEmpty) return ux.writeStderrLine("\nNo schema errors found");
      return results.length > 0 ? ux.writeStdout(() => encodeLintResults(results)) : Effect.void;
    },
  },
};

export const dbLintCommand = Command.make("lint", config).pipe(
  withSearchHints({
    intents: [
      "check my sql functions for errors",
      "find type mistakes in plpgsql code",
      "validate stored procedures and functions",
    ],
    keywords: ["plpgsql_check", "plpgsql"],
  }),
  withManagedHandler({ ...dbLintDeclaration, runtime: dbLintRuntime }),
  withSidebar({ title: "Lint local database" }),
  Command.withDescription("Checks a database for typing error."),
  Command.withShortDescription("Checks a database for typing error"),
  Command.withExamples([
    {
      command: "supabase db lint --schema public",
      description: "Lint only the public schema",
    },
    {
      command: "supabase db lint --fail-on warning",
      description: "Exit with a non-zero status if warnings or errors are found",
    },
    {
      command: "supabase db lint --fail-on error",
      description: "Exit with a non-zero status only if errors are found",
    },
    {
      command: "supabase db lint --ignore '42P01:pg_temp.' --fail-on error",
      description: "Ignore missing-relation errors whose message contains `pg_temp.`",
    },
    {
      command: `supabase db lint --ignore '42P01:"scratch_rows"' --fail-on error`,
      description:
        "Ignore a missing-relation error for an unqualified temp table by its quoted name",
    },
  ]),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "its transaction is always rolled back",
  }),
  withImpact("read"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["schema", "level", "ignore", "fail-on"] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
