import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  BranchesUnpauseNetworkError,
  BranchesUnpauseUnexpectedStatusError,
} from "../branches.errors.ts";
import { describeBranchTarget } from "../branches.consent.ts";
import { promptBranchId } from "../branches.prompt.ts";
import { resolveBranchProjectRef } from "../branches.resolver.ts";
import type { BranchesUnpauseFlags } from "./unpause.command.ts";

const mapUnpauseError = mapHttpError({
  networkError: BranchesUnpauseNetworkError,
  statusError: BranchesUnpauseUnexpectedStatusError,
  networkMessage: (cause) => `failed to unpause branch: ${cause}`,
  statusMessage: (status, body) => `unexpected unpause branch status ${status}: ${body}`,
});

export const branchesUnpause = Effect.fn("branches.unpause")(function* (
  flags: BranchesUnpauseFlags,
  ref: string,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  yield* Effect.annotateCurrentSpan("project.ref", ref);
  const branchInput = yield* promptBranchId(flags.name, ref);
  const branchRef = yield* resolveBranchProjectRef(branchInput, ref);
  yield* ux.requireHostedMutationConsent({
    action: `Unpause ${describeBranchTarget({ branchInput, branchRef, parentRef: ref })}`,
    details: [`Branch project ref: ${branchRef}`],
  });
  yield* ux
    .task("Unpausing branch...", api.v1.restoreAProject({ ref: branchRef }))
    .pipe(Effect.catch(mapUnpauseError));
  return { output: {} };
});
