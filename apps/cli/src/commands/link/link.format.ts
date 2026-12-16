import { homedir } from "node:os";

import { detailRows, nextStep, outcomeLine } from "../../shared/output/gutter.ts";
import { byLook } from "../../shared/output/look.ts";

const displayWorkdir = (workdir: string): string => {
  const home = homedir();
  return workdir === home || workdir.startsWith(`${home}/`)
    ? `~${workdir.slice(home.length)}`
    : workdir;
};

/** The folder being linked, shown on stderr before the link starts in the next look. */
export const linkDirectoryRow = (workdir: string): string =>
  byLook({
    current: "",
    next: `${detailRows([["Directory", displayWorkdir(workdir), "middle"]], process.stderr)}\n`,
  });

/** The established line `link` ends with; the next look shows {@link linkedLines} instead. */
export const finishedLine = (): string | undefined =>
  byLook({ current: "Finished supabase link.", next: undefined }, process.stdout);

/** What the next look prints once the link is written. */
export const linkedLines = (facts: {
  readonly ref: string;
  readonly projectName: string | undefined;
  readonly organization: string | undefined;
  readonly branchName: string | undefined;
}): string =>
  byLook(
    {
      current: "",
      next:
        outcomeLine(`Linked to ${facts.branchName ?? facts.projectName ?? facts.ref}`) +
        detailRows([
          [
            "Project",
            facts.projectName === undefined ? facts.ref : `${facts.projectName} (${facts.ref})`,
          ],
          ...(facts.organization === undefined
            ? []
            : [["Organization", facts.organization] as const]),
          ...(facts.branchName === undefined ? [] : [["Branch", facts.branchName] as const]),
        ]) +
        nextStep("Pull the remote schema into this folder", "supabase db pull"),
    },
    process.stdout,
  );
