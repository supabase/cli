import type { V1UpdateABranchConfigOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  BranchesUpdateNetworkError,
  BranchesUpdateUnexpectedStatusError,
} from "../branches.errors.ts";
import { branchTargetKind, describeBranchTarget } from "../branches.consent.ts";
import { promptBranchId } from "../branches.prompt.ts";
import { resolveBranchProjectRef } from "../branches.resolver.ts";
import type { BranchesUpdateFlags } from "./update.command.ts";

type UpdatedBranch = typeof V1UpdateABranchConfigOutput.Type;

const mapUpdateError = (targetKind: string) =>
  mapHttpError({
    networkError: BranchesUpdateNetworkError,
    statusError: BranchesUpdateUnexpectedStatusError,
    networkMessage: (cause) => `failed to update ${targetKind}: ${cause}`,
    statusMessage: (status, body) => `unexpected update branch status ${status}: ${body}`,
  });

export const branchesUpdate = Effect.fn("branches.update")(function* (
  flags: BranchesUpdateFlags,
  ref: string,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  yield* Effect.annotateCurrentSpan("project.ref", ref);

  const branchInput = yield* promptBranchId(flags.branchId, ref);
  const branchRef = yield* resolveBranchProjectRef(branchInput, ref);

  yield* ux.requireHostedMutationConsent({
    action: `Update ${describeBranchTarget({ branchInput, branchRef, parentRef: ref })}`,
    details: [
      `Branch project ref: ${branchRef}`,
      ...(Option.isSome(flags.name) ? [`Rename to: ${flags.name.value}`] : []),
      ...(Option.isSome(flags.gitBranch) ? [`Git branch: ${flags.gitBranch.value}`] : []),
      ...(Option.isSome(flags.persistent) ? [`Persistent: ${flags.persistent.value}`] : []),
      ...(Option.isSome(flags.notifyUrl) ? [`Notify URL: ${flags.notifyUrl.value}`] : []),
    ],
  });

  const targetKind = branchTargetKind({ branchRef, parentRef: ref });
  const updated: UpdatedBranch = yield* ux
    .task(
      "Updating branch...",
      api.v1.updateABranchConfig({
        branch_id_or_ref: branchRef,
        ...(Option.isSome(flags.name) ? { branch_name: flags.name.value } : {}),
        ...(Option.isSome(flags.gitBranch) ? { git_branch: flags.gitBranch.value } : {}),
        ...(Option.isSome(flags.persistent) ? { persistent: flags.persistent.value } : {}),
        ...(Option.isSome(flags.notifyUrl) ? { notify_url: flags.notifyUrl.value } : {}),
      }),
    )
    .pipe(Effect.catch(mapUpdateError(targetKind)));
  return { output: { ...updated, message: `Updated ${targetKind}` as const }, hookData: updated };
});
