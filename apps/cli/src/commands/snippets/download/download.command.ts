import { Layer } from "effect";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { downloadDelivery } from "../snippets.delivery.ts";
import { snippetsDownload } from "./download.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  snippetId: Argument.String("snippet-id").pipe(
    Argument.withDescription("ID of the SQL snippet to download."),
  ),
  ...projectTargetFlags(),
};
export type SnippetsDownloadFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["snippets", "download"]);
export const snippetsDownloadDelivery = { ...downloadDelivery, config, handler: snippetsDownload };
export const snippetsDownloadCommand = Command.make("download", config).pipe(
  withSearchHints({
    intents: [
      "get the SQL text of a saved dashboard query",
      "print a snippet from the SQL editor",
      "export a saved query",
    ],
    keywords: ["saved query"],
  }),
  withSidebar({ title: "Download SQL snippet content" }),
  Command.withDescription("Download contents of the specified SQL snippet."),
  Command.withShortDescription("Download contents of a SQL snippet"),
  Command.withExamples([
    {
      command: "supabase snippets download <snippet-id>",
      description: "Download the SQL contents of the given snippet",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-get-a-snippet", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...snippetsDownloadDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
