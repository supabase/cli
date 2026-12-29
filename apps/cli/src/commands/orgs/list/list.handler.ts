import type { V1ListAllOrganizationsOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  OrgsEnvNotSupportedError,
  OrgsListNetworkError,
  OrgsListUnexpectedStatusError,
} from "../orgs.errors.ts";
import type { OrgsListFlags } from "./list.command.ts";

type Organizations = typeof V1ListAllOrganizationsOutput.Type;

const mapListError = mapHttpError({
  networkError: OrgsListNetworkError,
  statusError: OrgsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list organizations: ${cause}`,
  statusMessage: (status, body) => `unexpected list organizations status ${status}: ${body}`,
});

export const orgsList = Effect.fn("orgs.list")(function* (_flags: OrgsListFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  // Spinner only runs in text mode, since it would corrupt machine-readable stdout. It
  // gates on output.format rather than outputFlagFormat because --output pretty keeps the format
  // "text" while still rendering the table.
  const fetching =
    output.format === "text" ? yield* output.task("Fetching organizations...") : undefined;
  const orgs: Organizations = yield* api.v1.listAllOrganizations().pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapListError),
  );
  yield* fetching?.clear ?? Effect.void;

  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new OrgsEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  return { output: { organizations: orgs, message: "" as const } };
});
