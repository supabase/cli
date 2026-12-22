import type { HelpSearchMatch, HelpSearchResult } from "./search.result.ts";

const GAP = "   ";
const INDENT = "    ";

const NO_MATCH = "No command matches those words. Run `supabase --help` to browse commands.";
const NOT_CONFIDENT_HEADER = "No confident match. Closest commands:";
const FOOTER = "Run `supabase <command> --help` for its flags and what it returns.";

const flagLabel = ({ name, value }: HelpSearchMatch["flags"][number]): string =>
  `${INDENT}--${name}${value === undefined ? "" : ` ${value}`}`;

/** Target, then what the command changes (read is the quiet default), then experimental. */
const matchTail = (match: HelpSearchMatch): string =>
  [
    match.runnable ? (match.target ?? "") : "(group)",
    match.effect === "write" || match.effect === "destructive" ? `· ${match.effect}` : "",
    match.stability === "experimental" ? "· experimental" : "",
  ]
    .filter((part) => part !== "")
    .join(" ");

/** Renders the same facts as the JSON result, one line per match with its flags beneath. */
export const formatHelpSearch = (result: HelpSearchResult): string => {
  if (result.matches.length === 0) return `${NO_MATCH}\n`;

  const labelWidth = Math.max(
    ...result.matches.flatMap((match) => [
      match.command.length,
      ...match.flags.map((flag) => flagLabel(flag).length),
    ]),
  );
  const summaryWidth = Math.max(...result.matches.map((match) => match.summary.length));
  const row = (label: string, summary: string, tail = "") =>
    `${label.padEnd(labelWidth)}${GAP}${tail === "" ? summary : `${summary.padEnd(summaryWidth)}${GAP}${tail}`}`.trimEnd();

  const lines = result.confident ? [] : [NOT_CONFIDENT_HEADER];
  for (const match of result.matches) {
    lines.push(row(match.command, match.summary, matchTail(match)));
    for (const flag of match.flags) lines.push(row(flagLabel(flag), flag.summary));
    const { enabled, enable } = match.availability;
    if (!enabled) lines.push(`${INDENT}not enabled${enable === null ? "" : `: ${enable}`}`);
  }
  return `${[...lines, "", FOOTER].join("\n")}\n`;
};
