/**
 * Names the target of a branch mutation in its consent text. The main branch is the parent project
 * itself, so a branch that resolves to `parentRef` is named as production. Its ref is left out
 * because the consent text already ends with the parent project.
 */
export const describeBranchTarget = (input: {
  /** The branch as the user gave or picked it: a name, a UUID or a project ref. */
  readonly branchInput: string;
  readonly branchRef: string;
  readonly parentRef: string;
}): string =>
  input.branchRef === input.parentRef
    ? "production (main branch)"
    : `preview branch ${input.branchInput}`;
