interface BranchTarget {
  readonly branchRef: string;
  readonly parentRef: string;
}

/**
 * Says whether a branch command targets production or a preview branch. The main branch is the
 * parent project itself, so a branch that resolves to `parentRef` is production.
 */
export const branchTargetKind = ({ branchRef, parentRef }: BranchTarget) =>
  branchRef === parentRef ? "production (main branch)" : "preview branch";

/**
 * Names the target of a branch mutation in its consent text. Production's ref is left out because
 * the consent text already ends with the parent project.
 */
export const describeBranchTarget = (
  input: BranchTarget & {
    /** The branch as the user gave or picked it: a name, a UUID or a project ref. */
    readonly branchInput: string;
  },
): string => {
  const kind = branchTargetKind(input);
  return kind === "preview branch" ? `${kind} ${input.branchInput}` : kind;
};
