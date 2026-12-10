import type { V1ListAllBranchesOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  BranchesEnvNotSupportedError,
  BranchesListNetworkError,
  BranchesListUnexpectedStatusError,
} from "../branches.errors.ts";
import type { BranchesListFlags } from "./list.command.ts";

type Branches = typeof V1ListAllBranchesOutput.Type;

const mapListError = mapHttpError({
  networkError: BranchesListNetworkError,
  statusError: BranchesListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list branch: ${cause}`,
  statusMessage: (status, body) => `unexpected list branch status ${status}: ${body}`,
});

export const branchesList = Effect.fn("branches.list")(function* (
  _flags: BranchesListFlags,
  ref: string,
) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  const resolver = yield* ProjectRefResolver;
  yield* Effect.annotateCurrentSpan("project.ref", ref);
  const fetching =
    output.format === "text" ? yield* output.task("Fetching branches...") : undefined;
  const branches: Branches = yield* api.v1.listAllBranches({ ref }).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapListError),
  );
  yield* Effect.annotateCurrentSpan("branch.count", branches.length);
  yield* fetching?.clear ?? Effect.void;

  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new BranchesEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  // Only the table needs the linked branch marker, not the parent request ref.
  const activeRef =
    output.format === "text" && (outputFlagFormat === undefined || outputFlagFormat === "pretty")
      ? yield* resolver.resolveOptional(Option.none())
      : Option.none<string>();
  return {
    output: { branches, message: "" as const },
    hookData: { activeRef: Option.getOrUndefined(activeRef) },
  };
});
