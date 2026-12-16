import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import {
  BranchesDisableNetworkError,
  BranchesDisableUnexpectedStatusError,
} from "../branches.errors.ts";
import type { BranchesDisableFlags } from "./disable.command.ts";

const mapDisableError = mapHttpError({
  networkError: BranchesDisableNetworkError,
  statusError: BranchesDisableUnexpectedStatusError,
  networkMessage: (cause) => `failed to disable preview branching: ${cause}`,
  statusMessage: (status, body) => `unexpected disable branching status ${status}: ${body}`,
});

export const branchesDisable = Effect.fn("branches.disable")(function* (
  flags: BranchesDisableFlags,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  // A checkout linked to a preview branch stores the branch ref. The API returns
  // 403 for that ref because disabling branching requires the parent project ref.
  const ref = yield* resolveProjectTarget(flags, { parent: true });
  yield* (yield* CommandProject).register(ref);
  yield* Effect.annotateCurrentSpan("project.ref", ref);
  yield* ux.requireHostedMutationConsent({ action: "Disable preview branching" });
  yield* ux
    .task("Disabling preview branching...", api.v1.disablePreviewBranching({ ref }))
    .pipe(Effect.catch(mapDisableError));
  return {
    output: { project_ref: ref, message: "Disabled preview branching for project" },
  } as const;
});
