import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  BranchesDeleteNetworkError,
  BranchesDeleteUnexpectedStatusError,
} from "../branches.errors.ts";
import { branchTargetKind, describeBranchTarget } from "../branches.consent.ts";
import { promptBranchId } from "../branches.prompt.ts";
import { resolveBranchProjectRef } from "../branches.resolver.ts";
import type { BranchesDeleteFlags } from "./delete.command.ts";

const mapDeleteError = (targetKind: string) =>
  mapHttpError({
    networkError: BranchesDeleteNetworkError,
    statusError: BranchesDeleteUnexpectedStatusError,
    networkMessage: (cause) => `failed to delete ${targetKind}: ${cause}`,
    statusMessage: (status, body) => `unexpected delete branch status ${status}: ${body}`,
  });

export const branchesDelete = Effect.fn("branches.delete")(function* (
  flags: BranchesDeleteFlags,
  ref: string,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  yield* Effect.annotateCurrentSpan("project.ref", ref);

  const branchInput = yield* promptBranchId(flags.name, ref);
  const branchRef = yield* resolveBranchProjectRef(branchInput, ref);

  yield* ux.requireHostedMutationConsent({
    action: `Delete ${describeBranchTarget({ branchInput, branchRef, parentRef: ref })}`,
    details: [`Branch project ref: ${branchRef}`],
  });

  const targetKind = branchTargetKind({ branchRef, parentRef: ref });
  yield* ux
    .task("Deleting branch...", api.v1.deleteABranch({ branch_id_or_ref: branchRef }))
    .pipe(Effect.catch(mapDeleteError(targetKind)));
  const message = `Deleted ${targetKind}` as const;
  yield* ux.writeStderrLine(`${message}: ${branchRef}`, {
    suppressInMachineMode: true,
  });
  return { output: { project_ref: branchRef, message } } as const;
});
