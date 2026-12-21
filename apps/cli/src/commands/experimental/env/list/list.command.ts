import { Schema } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../command-internal/command-permissions/model.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../../command-internal/management-api-runtime.layer.ts";
import { withOutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../../../command-internal/output-formats.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";
import { parentScopedProjectRef } from "../../../../command-internal/target/parent-scoped-project-ref.ts";
import { resolveProjectTarget } from "../../../../command-internal/target/resolve-project-target.ts";
import { projectTargetFlags } from "../../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { formatTimestamp } from "../../../../command-internal/timestamp.format.ts";
import { projectRefPicker } from "../../../../config/project-ref.layer.ts";
import { escapeControlCharacters } from "../../../../shared/output/escape-control-characters.ts";
import { linkedProjectCache } from "../../../../telemetry/linked-project-cache.layer.ts";
import { ENVIRONMENT_NAMES, environmentFlag } from "../env-environment.ts";
import { EnvListOutputFlagUnsupportedError } from "../env.errors.ts";
import type { EnvEntry } from "../env-entries.ts";
import { envList } from "./list.handler.ts";

const config = {
  ...projectTargetFlags({ parent: true }),
  environment: environmentFlag("to list"),
} as const;

export type EnvListFlags = CliCommand.Command.Config.Infer<typeof config>;

const renderEnvListRows = (entries: ReadonlyArray<EnvEntry>) =>
  entries.map((entry) => [
    escapeControlCharacters(entry.name),
    entry.value === undefined ? "(secret)" : escapeControlCharacters(entry.value),
    formatTimestamp(entry.updated_at),
  ]);

export const envListDeclaration = {
  config,
  output: Schema.Struct({
    project_ref: Schema.String,
    environment: Schema.Literals(ENVIRONMENT_NAMES),
    entries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        kind: Schema.Literals(["secret", "variable"]),
        value: Schema.optionalKey(Schema.String),
        created_at: Schema.String,
        updated_at: Schema.String,
      }),
    ),
  }),
  resolveProject: (flags: EnvListFlags) => resolveProjectTarget(flags, { parent: true }),
  handler: envList,
  hooks: {
    onResultReady: (
      { output }: { output: { environment: string; entries: ReadonlyArray<EnvEntry> } },
      { ux }: ResultReadyContext,
    ) =>
      output.entries.length === 0
        ? ux.writeStderrLine(`No secrets or variables on the ${output.environment} environment.`, {
            suppressInMachineMode: true,
          })
        : ux.table(() => ({
            headers: ["NAME", "VALUE", "UPDATED AT (UTC)"],
            rows: renderEnvListRows(output.entries),
          })),
  },
};

export const envListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see which secrets and variables an environment has",
      "check whether a key is set on production before merging",
      "read the variables my preview branches receive",
    ],
    keywords: ["env vars", "branching", "staging"],
  }),
  Command.withDescription(
    "List the secrets and variables of an environment of the linked project. Variables show their values; secrets show only their names, because their values can never be read back.",
  ),
  Command.withShortDescription("List the secrets and variables of an environment"),
  Command.withExamples([
    {
      command: "supabase env list --environment development",
      description: "List the values branches other than the default branch receive",
    },
    {
      command: "supabase env list --environment production --output-format json",
      description: "List production's keys as JSON, for scripts and agents",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          { operationId: "v2-list-environment-secrets", kind: "required" },
          { operationId: "v2-list-environment-variables", kind: "required" },
        ],
        noApiEffectFlags: ["environment"],
      },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({ ...envListDeclaration, runtime: managementApiRuntime(["env", "list"]) }),
  withOutputFlagPolicy({
    unsupported: () =>
      new EnvListOutputFlagUnsupportedError({ message: unsupportedOutputFlagMessage("env list") }),
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
