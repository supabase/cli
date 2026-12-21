import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import {
  validateOutputFormat,
  withCommandTelemetry,
} from "../../../telemetry/command-telemetry.ts";
import { vanitySubdomainsCheckAvailability } from "./check-availability.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  // Optional at parse time so the --experimental gate, login check, and project-ref
  // resolution all run first; required-ness is enforced in the handler after ref
  // resolution.
  desiredSubdomain: Flag.String("desired-subdomain").pipe(
    Flag.withDescription("The desired vanity subdomain to use for your Supabase project."),
    Flag.annotate(FlagDocumentation, { required: true }),
    Flag.optional,
  ),
} as const;

export type VanitySubdomainsCheckAvailabilityFlags = CliCommand.Command.Config.Infer<typeof config>;

export const vanitySubdomainsCheckAvailabilityCommand = Command.make(
  "check-availability",
  config,
).pipe(
  withSearchHints({
    intents: [
      "is this project URL name taken",
      "see if a subdomain name is free before claiming it",
      "test a vanity name",
    ],
    keywords: ["taken"],
  }),
  Command.withDescription("Checks if a desired subdomain is available for use."),
  Command.withShortDescription("Check subdomain availability"),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-check-vanity-subdomain-availability",
            kind: "required",
            when: [{ flag: "desired-subdomain", present: true }],
          },
          {
            operationId: "v1-check-vanity-subdomain-availability",
            kind: "required",
            when: [{ flag: "desired-subdomain", oneOf: [""] }],
          },
        ],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // An invalid `-o` value must win over a missing `--experimental` flag, so this
      // validation runs before the gate.
      yield* validateOutputFormat(RESOURCE_OUTPUT_FORMATS);
      // `managementApiRuntimeLayer` eagerly resolves an access token, so it's provided
      // inline after the experimental gate rather than via `Command.provide` on the
      // whole command — `Command.provide` would build the layer, and fail on a missing
      // token, before the gate ever runs.
      yield* requiredExperimentalAccess.check;
      return yield* vanitySubdomainsCheckAvailability(flags).pipe(
        withCommandTelemetry({ flags }),
        Effect.provide(managementApiRuntimeLayer(["vanity-subdomains", "check-availability"])),
      );
    }).pipe(withJsonErrorHandling),
  ),
  requiredExperimentalAccess.annotate,
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
