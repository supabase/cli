import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  withCondition,
  withContext,
} from "../../../command-internal/command-permissions/model.ts";
import {
  dbConfig,
  dbConfigLinked,
  dbConfigNamedProject,
} from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { Effect, Layer, Schema } from "effect";
import { yellow } from "../../../command-internal/colors.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { parseSchemaFlags } from "../../../command-internal/schema-flags.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { dbDiff } from "./diff.handler.ts";
import { dbDiffRuntimeLayer } from "./diff.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  // The engine flags are a mutually-exclusive group, modelled as `Option` so the mutex check keys
  // off whether the flag was passed; engine selection uses its value.
  useMigra: Flag.Boolean("use-migra").pipe(
    Flag.withDescription("Use migra to generate schema diff."),
    Flag.optional,
  ),
  usePgAdmin: Flag.Boolean("use-pgadmin").pipe(
    Flag.withDescription("Use pgAdmin to generate schema diff."),
    Flag.optional,
  ),
  // Kept parsed (and hidden) only so using it produces an actionable removal error instead of
  // an unknown-flag parse error; see diff.handler.ts.
  usePgSchema: Flag.Boolean("use-pg-schema").pipe(
    Flag.withDescription("Removed: use the default pg-delta engine or --use-migra instead."),
    Flag.optional,
    Flag.withHidden,
  ),
  usePgDelta: CliConfigKeys.experimental.pgdelta.enabled.flag({
    name: "use-pg-delta",
    description: "Use pg-delta to generate schema diff.",
  }),
  strictCoverage: Flag.Boolean("strict-coverage").pipe(
    Flag.withDescription(
      "Fail when bundled pg-delta finds schema objects it cannot manage instead of leaving them unmanaged.",
    ),
    Flag.withDefault(false),
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription(
      "Diff from local, migrations, remote (always the linked project), a project ref, a branch, or a Postgres URL.",
    ),
    Flag.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription(
      "Diff to local, migrations, remote (always the linked project), a project ref, a branch, or a Postgres URL.",
    ),
    Flag.optional,
  ),
  output: Flag.String("output").pipe(
    Flag.withAlias("o"),
    Flag.withDescription(
      "Write flattened explicit diff SQL to a file for review; this is not a portable apply script.",
    ),
    Flag.optional,
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
  file: Flag.String("file").pipe(
    Flag.withAlias("f"),
    Flag.withDescription(
      "In normal mode, names and saves the complete schema diff as a new migration; it does not filter objects. Ignored with --from/--to.",
    ),
    Flag.optional,
  ),
  schema: Flag.String("schema").pipe(
    Flag.withAlias("s"),
    Flag.withDescription("Comma separated list of schema to include."),
    Flag.atLeast(0),
    // `--schema`/`-s` CSV-parses each value; use the shared helper so quoted
    // commas survive and malformed CSV fails at parse time.
    Flag.mapTryCatch(
      (rawValues) => parseSchemaFlags(rawValues),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
} as const;

export type DbDiffFlags = CliCommand.Command.Config.Infer<typeof config>;

// An explicit `--from`/`--to` of `remote` or the deprecated `linked` resolves the linked project.
const explicitLinkedSide = (flag: "from" | "to") =>
  withCondition(compose(dbConfigLinked, linkedProjectCache), { flag, oneOf: ["linked", "remote"] });

// Conditions can't tell a ref or branch from `local`, `migrations` or a URL; any value declares it.
const explicitNamedProjectSide = (flag: "from" | "to") =>
  withContext(
    withCondition(compose(dbConfigNamedProject, linkedProjectCache), { flag, present: true }),
    `--${flag} is a project ref or branch name, not local, migrations, remote or a URL`,
  );

const explicitBranchSide = (flag: "from" | "to") =>
  ({
    operationId: "v1-list-all-branches",
    kind: "required",
    when: [{ flag, present: true }],
    context: `--${flag} is a branch name or UUID, not local, migrations, remote, a project ref or a URL`,
  }) as const;

export const dbDiffDeclaration = {
  config,
  handler: dbDiff,
  output: Schema.Struct({
    diff: Schema.String,
    file: Schema.NullOr(Schema.String),
    files: Schema.optionalKey(Schema.Array(Schema.String)),
    schemas: Schema.Array(Schema.String),
    engine: Schema.String,
    dropStatements: Schema.optionalKey(Schema.Array(Schema.String)),
    advisories: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          code: Schema.String,
          severity: Schema.String,
          message: Schema.String,
          context: Schema.Struct({
            baseline: Schema.String,
            declarativePath: Schema.NullOr(Schema.String),
            fileFlagFiltersObjects: Schema.Boolean,
          }),
        }),
      ),
    ),
    message: Schema.String,
  }),
  hooks: {
    onResultReady: Effect.fnUntraced(function* (
      { output, hookData }: Effect.Success<ReturnType<typeof dbDiff>>,
      { ux }: ResultReadyContext,
    ) {
      // Explicit review SQL is verbatim. Migration diffs add a newline before warnings.
      if (!hookData) {
        if (output.file === null) yield* ux.writeStdout(output.diff);
        return;
      }
      if (output.file === null && output.diff.length >= 2) yield* ux.writeStdoutLine(output.diff);
      const drops = output.dropStatements;
      if (drops.length === 0) return;
      yield* ux.writeStderrLine(
        hookData.hasHazards
          ? "Found destructive changes in schema diff. Please double check if these are expected:"
          : "Found drop statements in schema diff. Please double check if these are expected:",
      );
      yield* ux.writeStderrLine(yellow(drops.join("\n")));
    }),
  },
};

export const dbDiffCommand = Command.make("diff", config).pipe(
  withSearchHints({
    intents: [
      "see what changed in my tables since the last migration",
      "compare local schema to the remote database",
      "generate migration sql from schema changes I made directly in the database",
    ],
    keywords: ["schema diff", "migra", "drift"],
  }),
  Command.withDescription(
    "Compares a shadow built from supabase/migrations with a live database (the local database by default, or the one --remote selects). Declarative files under supabase/schemas are not part of this baseline. Output is printed by default; in normal mode, -f names and saves the complete diff as a migration and does not filter objects. Explicit --from/--to output is flattened review SQL, not a portable apply script.",
  ),
  Command.withShortDescription("Diffs a database for schema changes"),
  Command.withExamples([
    {
      command: "supabase db diff -f add_profiles",
      description: "Save local schema changes as a new migration",
    },
    {
      command: "supabase db diff --schema public,extensions",
      description: "Diff only the public and extensions schemas",
    },
  ]),
  withManagedHandler({
    ...dbDiffDeclaration,
    runtime: {
      required: Layer.empty,
      completion: commandProjectLayer.pipe(Layer.provideMerge(dbDiffRuntimeLayer)),
    },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason:
      "only reads a hosted target; writes local migration files and the local migration history",
  }),
  withImpact({
    default: "read",
    when: [
      { flag: "output", impact: "destructive" },
      { flag: "file", impact: "write" },
    ],
  }),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      {
        operations: [explicitBranchSide("from"), explicitBranchSide("to")],
        noApiEffectFlags: [
          "use-migra",
          "use-pgadmin",
          "use-pg-schema",
          "use-pg-delta",
          "strict-coverage",
          "output",
          "file",
          "schema",
        ],
      },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      explicitLinkedSide("from"),
      explicitLinkedSide("to"),
      explicitNamedProjectSide("from"),
      explicitNamedProjectSide("to"),
      branchResolution,
    ),
  ),
);
