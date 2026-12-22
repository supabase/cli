import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command, Flag, Param } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  withCondition,
  withContext,
  type EntryCondition,
} from "../../../command-internal/command-permissions/model.ts";
import {
  dbConfigLinked,
  dbConfigPoolerFallbackLinked,
} from "../../../command-internal/db-config.layer.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { parseSchemaFlags } from "../../../command-internal/schema-flags.ts";
import { GLOBAL_FLAGS } from "../../../command-internal/global-flags.ts";
import {
  PERSISTENT_VALUE_FLAG_NAMES,
  PERSISTENT_VALUE_FLAG_SHORTHANDS,
} from "../../../shared/cli/flag-groups.ts";
import { genTypes } from "./types.handler.ts";
import {
  GEN_TYPES_LANGUAGES,
  GEN_TYPES_LANGUAGE_FLAG_NAMES,
  genTypesLanguageFlags,
} from "./types.languages.ts";
import { genTypesRuntimeLayer } from "./types.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import {
  deprecatedProjectIdFlag,
  targetFlags,
} from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import {
  STACK_SELECTOR_FLAGS,
  STACK_SELECTOR_FLAG_NAMES,
} from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  projectId: deprecatedProjectIdFlag,
  lang: Flag.Literals("lang", GEN_TYPES_LANGUAGES).pipe(
    Flag.withDescription("Output language of the generated types."),
    Flag.withDefault("typescript"),
  ),
  schema: Flag.String("schema").pipe(
    Flag.withAlias("s"),
    Flag.withDescription("Comma separated list of schema to include."),
    Flag.atLeast(0),
    Flag.mapTryCatch(
      (rawValues) => parseSchemaFlags(rawValues),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  // Hidden: Effect V4 has no `Flag.withDeprecated`; the handler prints the deprecation line.
  postgrestV9Compat: Flag.Boolean("postgrest-v9-compat").pipe(
    Flag.withDescription("Generate types compatible with PostgREST v9 and below."),
    Flag.withHidden,
    Flag.withDefault(false),
  ),
  queryTimeout: Flag.String("query-timeout").pipe(
    Flag.withDescription("Maximum timeout allowed for the database query."),
    Flag.withDefault("15s"),
  ),
} as const;

/** Every flag name `gen types` already answers to: its own, the globals, and Effect's built-ins. */
const GEN_TYPES_RESERVED_FLAG_NAMES: ReadonlyArray<string> = [
  "remote",
  "local",
  "linked",
  "db-url",
  "project-ref",
  "project-id",
  "lang",
  "schema",
  "s",
  "postgrest-v9-compat",
  "query-timeout",
  ...GLOBAL_FLAGS.map((flag) => flag.id),
  ...PERSISTENT_VALUE_FLAG_NAMES,
  ...PERSISTENT_VALUE_FLAG_SHORTHANDS.keys(),
  "help",
  "h",
  "version",
  "v",
  "wizard",
  "completions",
  "log-level",
];

const flagsConfig = { ...config, ...genTypesLanguageFlags(GEN_TYPES_RESERVED_FLAG_NAMES) };

const commandConfig = {
  ...flagsConfig,
  language: Argument.String("language").pipe(Argument.optional, Param.withHidden),
} as const;

/** The registry's language flags are only known at runtime; read them through `languageOptionValues`. */
export type GenTypesFlags = CliCommand.Command.Config.Infer<typeof flagsConfig> &
  Readonly<Record<string, unknown>>;

const notBranch = "the ref names a project, not a preview branch";
// A run without a linked target uses a local or `--remote=<url>` database, or fails before the API.
const remoteTarget: ReadonlyArray<EntryCondition> = [
  { dbTarget: ["linked"] },
  { flag: "postgrest-v9-compat", is: false },
];

const genTypesHandler = (flags: CliCommand.Command.Config.Infer<typeof commandConfig>) =>
  genTypes(flags).pipe(
    withCommandTelemetry({
      flags,
      config: flagsConfig,
    }),
    withJsonErrorHandling,
  );

export const genTypesCommand = Command.make("types", commandConfig).pipe(
  withSearchHints({
    intents: [
      "get TypeScript types for my database tables",
      "generate typed client definitions from my schema",
      "create Go, Swift or Python types for my tables",
    ],
    keywords: ["typescript", "typegen", "type definitions", "database types", "swift", "python"],
  }),
  withSidebar({ title: "Generate types (Postgres schema)" }),
  Command.withDescription("Generate types from Postgres schema."),
  Command.withShortDescription("Generate types from Postgres schema"),
  Command.withExamples([
    {
      command: "supabase gen types",
      description: "Generate types from the local dev database",
    },
    {
      command: "supabase gen types --lang=go --remote",
      description: "Generate Go types from the linked project",
    },
    {
      command: "supabase gen types --schema public --schema private --remote=abcdefghijklmnopqrst",
      description: "Generate types from a project ref with specific schemas",
    },
    {
      command: "supabase gen types --schema public --schema auth --remote='postgresql://...'",
      description: "Generate types from a database URL",
    },
  ]),
  Command.withHandler(genTypesHandler),
  Command.provide(genTypesRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(commandConfig),
  withTargetPolicy({ group: "selectable", consent: "none", consentExemptReason: "read-only" }),
  withImpact("read"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    remoteTarget.reduce(
      (fragment, condition) => withCondition(fragment, condition),
      compose(
        {
          operations: [
            {
              operationId: "v1-generate-typescript-types",
              kind: "required",
              when: [{ flag: "lang", oneOf: ["typescript"] }],
              context:
                "direct generation is not eligible (the ref is not the linked project, supabase/.temp/rest-version is missing, or no database password resolves), or it failed before introspection started (project lookup, config, connection, TLS, authentication or pooler failure); a generator failure does not fall back",
            },
            {
              operationId: "v1-get-project",
              kind: "required",
              context:
                "every language but TypeScript; TypeScript only when direct generation is eligible",
            },
            {
              operationId: "v1-get-a-branch-config",
              kind: "required",
              context: "the project lookup returns 404, so the ref names a preview branch",
            },
            {
              operationId: "v1-get-pooler-config",
              kind: "required",
              context: `${notBranch}, the direct database host is unreachable (IPv4-only network) and there is no usable saved supabase/.temp/pooler-url (--remote=<ref>, --project-ref and --project-id ignore the saved file)`,
            },
            {
              operationId: "v1-get-pooler-config",
              kind: "required",
              context:
                "the ref names a preview branch and generating against its direct host fails with an IPv6 connectivity error",
            },
          ],
          noApiEffectFlags: [
            "schema",
            "query-timeout",
            ...GEN_TYPES_LANGUAGE_FLAG_NAMES,
            ...STACK_SELECTOR_FLAG_NAMES,
          ],
        },
        withContext(dbConfigLinked, notBranch),
        withContext(dbConfigPoolerFallbackLinked, notBranch),
        projectRefPicker,
        linkedProjectCache,
        branchResolution,
      ),
    ),
  ),
);
