import { V1ListAllOrganizationsOutput } from "@supabase/api/effect";
import { Schema } from "effect";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
} from "../../../command-internal/struct-output.encoders.ts";
import { ORGS_LIST_SHAPE, ORGS_TOML_WRAPPER_SHAPE } from "../orgs.response-shape.ts";
import { renderOrgsListTable } from "../orgs.format.ts";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { orgsList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {};
export type OrgsListFlags = CliCommand.Command.Config.Infer<typeof config>;

export const orgsListDelivery = {
  config,
  handler: orgsList,
  output: Schema.Struct({
    organizations: V1ListAllOrganizationsOutput,
    message: Schema.Literal(""),
  }),
  hooks: {
    onV3ResultEncode: (
      {
        output: { organizations },
      }: { output: { organizations: typeof V1ListAllOrganizationsOutput.Type } },
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeSortedJson(organizations);
      if (outputFlag === "yaml") return encodeStructYaml(organizations, ORGS_LIST_SHAPE);
      if (outputFlag === "toml")
        return encodeStructToml({ organizations }, ORGS_TOML_WRAPPER_SHAPE);
      return format === "text" ? renderOrgsListTable(organizations) : undefined;
    },
  },
};

export const orgsListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: ["find my organization id", "see which organizations I am a member of"],
    keywords: ["org id", "slug"],
  }),
  Command.withDescription("List all organizations the logged-in user belongs."),
  Command.withShortDescription("List all organizations"),
  withPermissions({ operations: [{ operationId: "v1-list-all-organizations", kind: "required" }] }),
  withManagedHandler({
    ...orgsListDelivery,
    runtime: managementApiRuntime(["orgs", "list"]),
  }),
  withTargetPolicy({ group: "account", consent: "none" }),
  withImpact("read"),
);
