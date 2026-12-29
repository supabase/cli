import type { V1CreateABranchOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { detectGitBranch } from "../../../shared/git/git-branch.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import {
  BranchesBranchNameEmptyError,
  BranchesCreateNetworkError,
  BranchesCreateUnexpectedStatusError,
} from "../branches.errors.ts";
import type { BranchesCreateFlags } from "./create.command.ts";

type CreatedBranch = typeof V1CreateABranchOutput.Type;

const mapCreateError = mapHttpError({
  networkError: BranchesCreateNetworkError,
  statusError: BranchesCreateUnexpectedStatusError,
  networkMessage: (cause) => `failed to create preview branch: ${cause}`,
  statusMessage: (status, body) => `unexpected create branch status ${status}: ${body}`,
});

export const branchesCreate = Effect.fn("branches.create")(function* (flags: BranchesCreateFlags) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;

  // The name defaults to the current git branch when the arg is omitted.
  let branchName = Option.getOrElse(flags.name, () => "");
  // An explicit `--git-branch` flag takes precedence over the auto-detected branch.
  let gitBranchForBody = Option.getOrUndefined(flags.gitBranch);
  let nameFromGitBranch = false;

  if (branchName.length === 0) {
    const gitBranch = yield* detectGitBranch();
    if (Option.isSome(gitBranch) && gitBranch.value.length > 0) {
      branchName = gitBranch.value;
      nameFromGitBranch = true;
      if (gitBranchForBody === undefined) {
        gitBranchForBody = gitBranch.value;
      }
    }
  }

  if (branchName.length === 0) {
    return yield* new BranchesBranchNameEmptyError({
      message: "branch name cannot be empty",
    });
  }

  // `branches` is parent-scoped: after `supabase link <branch>`, `supabase/.temp/project-ref`
  // holds the branch's own ref, and the platform 403s on that ref for every branches-management
  // endpoint.
  const ref = yield* resolveProjectTarget(
    { remote: flags.remote, projectRef: flags.projectRef },
    { parent: true },
  );
  yield* Effect.annotateCurrentSpan("project.ref", ref);

  yield* (yield* CommandProject).register(ref);
  yield* ux.requireHostedMutationConsent({
    action: `Create preview branch ${branchName}`,
    details: [
      ...(nameFromGitBranch ? ["Branch name taken from the current git branch"] : []),
      ...(Option.isSome(flags.region) ? [`Region: ${flags.region.value}`] : []),
      ...(Option.isSome(flags.size) ? [`Instance size: ${flags.size.value}`] : []),
      ...(Option.isSome(flags.persistent) ? [`Persistent: ${flags.persistent.value}`] : []),
      ...(Option.isSome(flags.withData) ? [`With production data: ${flags.withData.value}`] : []),
    ],
  });

  const created: CreatedBranch = yield* ux
    .task(
      "Creating branch...",
      api.v1.createABranch({
        ref,
        branch_name: branchName,
        is_default: false,
        ...(gitBranchForBody !== undefined ? { git_branch: gitBranchForBody } : {}),
        ...(Option.isSome(flags.region) ? { region: flags.region.value } : {}),
        ...(Option.isSome(flags.size) ? { desired_instance_size: flags.size.value } : {}),
        ...(Option.isSome(flags.persistent) ? { persistent: flags.persistent.value } : {}),
        ...(Option.isSome(flags.withData) ? { with_data: flags.withData.value } : {}),
        ...(Option.isSome(flags.notifyUrl) ? { notify_url: flags.notifyUrl.value } : {}),
      }),
    )
    .pipe(Effect.catch(mapCreateError));
  return { output: { ...created, message: "Created preview branch" }, hookData: created } as const;
});
