import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  BranchesPauseNetworkError,
  BranchesPauseUnexpectedStatusError,
} from "../branches.errors.ts";
import { describeBranchTarget } from "../branches.consent.ts";
import { promptBranchId } from "../branches.prompt.ts";
import { resolveBranchProjectRef } from "../branches.resolver.ts";
import type { BranchesPauseFlags } from "./pause.command.ts";

const mapPauseError = mapHttpError({
  networkError: BranchesPauseNetworkError,
  statusError: BranchesPauseUnexpectedStatusError,
  networkMessage: (cause) => `failed to pause branch: ${cause}`,
  statusMessage: (status, body) => `unexpected pause branch status ${status}: ${body}`,
});

export const branchesPause = Effect.fn("branches.pause")(function* (
  flags: BranchesPauseFlags,
  ref: string,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  yield* Effect.annotateCurrentSpan("project.ref", ref);
  const branchInput = yield* promptBranchId(flags.name, ref);
  const branchRef = yield* resolveBranchProjectRef(branchInput, ref);
  yield* ux.requireHostedMutationConsent({
    action: `Pause ${describeBranchTarget({ branchInput, branchRef, parentRef: ref })}`,
    details: [`Branch project ref: ${branchRef}`],
  });
  yield* ux
    .task("Pausing branch...", api.v1.pauseAProject({ ref: branchRef }))
    .pipe(Effect.catch(mapPauseError));
  return { output: {} };
});
