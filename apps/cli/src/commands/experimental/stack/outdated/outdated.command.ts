import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackOutdated } from "./outdated.handler.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

export const stackOutdatedCommand = Command.make("outdated").pipe(
  withSearchHints({
    intents: [
      "check if locked service versions have newer releases",
      "preview what a version update would change",
      "see whether supabase.lock is behind the config",
    ],
    keywords: ["newer", "versions", "lockfile", "stale", "pins"],
  }),
  Command.withDescription(
    "Report, for each service in supabase/supabase.lock, the release supabase stack update would lock instead, this CLI's bundled pin, and whether the entry is out of date with the project config file. " +
      "Read-only: it writes nothing and downloads no artifacts.",
  ),
  Command.withShortDescription("Show locked service versions with newer releases"),
  Command.withExamples([
    {
      command: "supabase stack outdated",
      description: "List what supabase stack update would change",
    },
  ]),
  withPermissions({ operations: [] }),
  Command.withHandler(() => stackOutdated().pipe(withCommandTelemetry(), withJsonErrorHandling)),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags({}),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
