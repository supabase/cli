import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

export const stackListCommand = Command.make("list").pipe(
  withSearchHints({
    intents: [
      "see every local stack on this machine",
      "find the name or id of a stack",
      "which projects and branches have a stack",
    ],
    keywords: ["inventory", "registry", "stacks", "ids"],
  }),
  Command.withDescription("List persisted managed local Supabase stacks."),
  Command.withShortDescription("List managed local stacks"),
  withPermissions({ operations: [] }),
  Command.withHandler(() => stackList().pipe(withCommandTelemetry(), withJsonErrorHandling)),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
