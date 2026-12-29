import type * as CliCommand from "effect/cli/Command";
import { Layer, Schema, flow } from "effect";

import { withImpact } from "../../../command-internal/command-impact.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import type { ResultReadyContext, TableData } from "../../../command-internal/command-executor.ts";
import { inspectDbRuntimeLayer } from "./db.layers.ts";

/** The persistent flag set every `inspect db` subcommand inherits. */
export const INSPECT_DB_FLAGS = targetFlags({ subject: "database", dbUrl: true });

export type InspectDbFlags = CliCommand.Command.Config.Infer<typeof INSPECT_DB_FLAGS>;

/** The Management API calls every `inspect db` subcommand makes, all through the database-config resolver. */
export const INSPECT_DB_PERMISSIONS = compose(dbConfig, branchResolution);
/** Target policy and impact shared by every `inspect db` command; each only reads statistics. */
export const withInspectDbReadPolicy = flow(
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "read-only",
  }),
  withImpact("read"),
);

const output = Schema.Struct({
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  report: Schema.optional(Schema.Unknown),
  message: Schema.String,
});

export const inspectDbDeclaration = (leaf: string) => ({
  config: INSPECT_DB_FLAGS,
  output,
  runtime: { required: Layer.empty, completion: inspectDbRuntimeLayer(leaf) },
  hooks: {
    onResultReady: (
      { hookData }: { hookData: { buildTable: () => TableData } | { render: () => string } },
      { ux }: ResultReadyContext,
    ) =>
      "buildTable" in hookData
        ? ux.table(hookData.buildTable)
        : ux.writeStdoutLine(() => hookData.render().replace(/\n$/, "")),
  },
});
