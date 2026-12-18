import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { dbReadLayer } from "../shared/db-read.layer.ts";
import { check } from "./check.handler.ts";

const selector = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.atLeast(0));
const config = {
  ...targetFlags({ subject: "database", dbUrl: true, urlOnly: true }),
  surface: Flag.Literals("surface", ["direct", "database"] as const).pipe(
    Flag.withDefault("direct"),
    Flag.withDescription(
      "Use `database` to require checks for accessible views and routines in the selected schemas. Unsupported routes block a clean result.",
    ),
  ),
  identity: Flag.Literals("identity", ["postgres", "supabase"] as const).pipe(
    Flag.optional,
    Flag.withDescription(
      "Choose the identity model. Use `postgres` for database roles or `supabase` for gateway-bound request subjects.",
    ),
  ),
  table: selector("table", "Check a schema-qualified table. Repeat to include more tables."),
  schema: selector("schema", "Check tables in this schema. Repeat to include more schemas."),
  role: selector("role", "Check access as this database role. Repeat to include more roles."),
  operation: selector(
    "operation",
    "Check `select`, `insert`, `update`, or `delete`. Repeat to include more operations.",
  ),
  intent: Flag.String("intent").pipe(
    Flag.optional,
    Flag.withDescription(
      "Require rules or examples from this TOML file. The default lookup is `supabase/rls-check.toml`.",
    ),
  ),
  snapshot: Flag.String("snapshot").pipe(
    Flag.optional,
    Flag.withDescription(
      "Save sensitive metadata to a new local JSON file. Use `@HEAD` to store it by commit in Git metadata.",
    ),
  ),
  base: Flag.String("base").pipe(
    Flag.optional,
    Flag.withDescription(
      "Compare with a trusted `.json` snapshot or a saved local revision such as `main`.",
    ),
  ),
  reproduce: Flag.Boolean("reproduce").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Illustrate a SELECT review using synthetic rows and a reconstructed policy. The example cannot confirm actual access. Requires local Docker and a cached `postgres:17-alpine` image matching the server.",
    ),
  ),
};
export type CheckFlags = CliCommand.Command.Config.Infer<typeof config>;
const leaf = Command.make("check", config).pipe(
  withSearchHints({
    intents: [
      "check row level security policies",
      "understand who can access my database tables",
      "review table access before deploying",
    ],
    keywords: ["rls", "policies", "access"],
  }),
  withSidebar({ title: "Check row level security" }),
  Command.withDescription(
    "Preview direct table access checks using read-only Postgres metadata. On Postgres 17, check whether policies require a caller match or meet the limits in `supabase/rls-check.toml`. By default local checks use `anon` and `authenticated`, and direct URLs use database roles. Override with `--identity`. Exit codes are 0 for pass or denied, 1 for review or violation, 2 for incomplete, and 3 for input or connection errors.",
  ),
  Command.withShortDescription("Check direct table access"),
  Command.withExamples([
    {
      command: "supabase db rls check",
      description: "Check the local database without a rules file",
    },
    {
      command: "supabase db rls check --table public.posts --role authenticated --operation select",
      description: "Explain read access to posts",
    },
    {
      command: "supabase db rls check --intent supabase/rls-check.toml --output-format json",
      description: "Require an intent file and return a JSON report",
    },
    {
      command: "supabase db rls check --snapshot @HEAD",
      description: "Save a private baseline after preparing the database for the current commit",
    },
    {
      command: "supabase db rls check --base main --output-format json",
      description: "Compare the candidate with a saved baseline for the local main branch",
    },
    {
      command: "supabase db rls check --surface database --operation select",
      description: "Include views and routines in read checks",
    },
  ]),
  Command.withHandler((flags) =>
    check(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["db", "rls", "check"])),
  Command.provide(dbReadLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "reads only Postgres catalog metadata",
  }),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "stack",
      "local",
      "linked",
      "db-url",
      "project-ref",
      "remote",
      "identity",
      "surface",
      "table",
      "schema",
      "role",
      "operation",
      "intent",
      "reproduce",
      "base",
      "snapshot",
    ],
  }),
);
export const dbRlsCommand = Command.make("rls").pipe(
  withSearchHints({
    intents: ["inspect row level security policies", "review database access policies"],
    keywords: ["policies", "permissions"],
  }),
  Command.withDescription("Inspect row level security (RLS) policies."),
  Command.withSubcommands([leaf]),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
);
