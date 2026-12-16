/* oxlint-disable effecttsgo/global-console, effecttsgo/node-builtin-import -- standalone Bun dev script for the output gallery, not CLI runtime code */
/* Finds which change patterns (listed in gallery-changes.json) each gallery command shows,
   by comparing the plain text of the current look with the next look, record by record.
   gallery.ts calls detectChanges() on every build, so the lists follow the latest captures;
   `bun scripts/gallery.ts <records> <out.html> --write-changes` also saves them into the JSON. */

interface ChangePattern {
  readonly id: string;
  readonly kind: "standard" | "gap";
  readonly name: string;
  readonly description: string;
  readonly before: string;
  readonly after: string;
  /** A short margin note on what changed, pointing at the example. */
  readonly note?: string;
  /** Line patterns that pick a real example and keep its relevant lines bright; the rest fade. */
  readonly focus?: { readonly current: string; readonly next: string };
  /** What the note's arrow points at: the end of the changed line (default) or its left-column icon. */
  readonly point?: "line" | "icon";
  /** Mark commands whose current look did not do this at all, so the change is new for them. */
  readonly trackGained?: boolean;
}

interface CommandChanges {
  patterns: string[];
  gained: string[];
  notes: string[];
}

export interface ChangesFile {
  readonly about: string;
  readonly patterns: ChangePattern[];
  commands: Record<string, CommandChanges>;
}

/** One interactive record as plain text: both looks, exit codes and arguments. */
export interface TextRecord {
  readonly command: string;
  readonly args: readonly string[];
  readonly current: string;
  readonly next: string;
  readonly currentExit: number;
  readonly nextExit: number;
}

interface Table {
  readonly header: string[];
  readonly rows: string[][];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(utc\)/g, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Tables the current look drew: `a | b` with a dashed rule, or box-drawn ┌─┬─┐ tables. */
function tablesIn(text: string): Table[] {
  const lines = text.split("\n");
  const out: Table[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i > 0 && /^\s*-+(\|-+)+\s*$/.test(line)) {
      const header = lines[i - 1]!.split("|").map((c) => c.trim());
      const rows: string[][] = [];
      for (let j = i + 1; j < lines.length && lines[j]!.includes("|"); j++)
        rows.push(lines[j]!.split("|").map((c) => c.trim()));
      out.push({ header, rows });
    } else if (line.trimStart().startsWith("┌")) {
      const cells = (l: string) =>
        l
          .split("│")
          .slice(1, -1)
          .map((c) => c.trim());
      const header = cells(lines[i + 1] ?? "");
      const rows: string[][] = [];
      let j = i + 3;
      for (; j < lines.length && !lines[j]!.trimStart().startsWith("└"); j++) {
        const row = cells(lines[j]!);
        if (row[0] !== "") rows.push(row); // a blank first cell continues a multi-line value
      }
      out.push({ header, rows });
      i = j;
    }
  }
  return out;
}

const hasLabelRow = (text: string, label: string) =>
  new RegExp(`^\\s+${escapeRe(norm(label))}\\s{2,}\\S`, "im").test(text.replace(/_/g, " "));

/** The next look shows two or more of the table's headings on one line: a plain table.
    Headings may be renamed or dropped (projects list), so any two in order will do. */
const hasPlainTable = (text: string, t: Table) => {
  const cells = t.header.map(norm).filter((c) => c !== "");
  if (cells.length < 2) return false;
  return text.split("\n").some((line) => {
    if (line.includes("|")) return false;
    const l = ` ${line.toLowerCase().replace(/_/g, " ").trim()} `;
    let found = 0;
    let from = 0;
    for (const c of cells) {
      const at = l.indexOf(` ${c} `, from);
      if (at < 0) continue;
      found++;
      from = at + c.length + 1;
    }
    return found >= 2 && /\S {2,}\S/.test(line);
  });
};

const success = (r: TextRecord) => r.currentExit === 0 && r.nextExit === 0;
const outcomeLine = /^✓ (?!Confirmed with --yes)/m;
const changesSomething = (r: TextRecord) =>
  /Confirmed by --yes/.test(r.current) || /^✓ Confirmed with --yes/m.test(r.next);

type Detector = (r: TextRecord) => { readonly next: boolean; readonly current?: boolean };

/* One detector per pattern id in gallery-changes.json. `next` says the next look shows the
   pattern in this record; `current` says the current look already did the same job its own way. */
const detectors: Record<string, Detector> = {
  "opening-line": (r) => ({ next: /^➜ /m.test(r.next) }),
  gutter: (r) => ({ next: /^[➜✓✗!?] /m.test(r.next) && /^ {2}\S/m.test(r.next) }),
  "step-timing": (r) => ({ next: /^➜ .*\[\d+(\.\d+)?m?s\]/m.test(r.next) }),
  "target-row": (r) => ({
    next: /^ {2}Target {2,}/m.test(r.next),
    current: /^Target: /m.test(r.current),
  }),
  "branch-target": (r) => ({ next: /▲ Preview/.test(r.next) }),
  "yes-confirmation": (r) => ({
    next: /^✓ Confirmed with --yes/m.test(r.next),
    current: /Confirmed by --yes/.test(r.current),
  }),
  "outcome-confirmation": (r) => ({
    next: success(r) && outcomeLine.test(r.next),
    current:
      r.currentExit === 0 &&
      /^(Created|Deleted|Downloaded|Finished|Started|Activated|Disabled|Removed|Updated|Linked|Pushed|Repaired|Successfully)\b/m.test(
        r.current,
      ),
  }),
  "error-block": (r) => ({ next: /^✗ /m.test(r.next), current: r.currentExit !== 0 }),
  "api-error-wording": (r) => ({
    next: /The API returned \d{3} [A-Z]/.test(r.next),
    current: /status \d{3}:/.test(r.current),
  }),
  "plain-tables": (r) => ({
    next: tablesIn(r.current).some((t) => t.header.length >= 2 && hasPlainTable(r.next, t)),
  }),
  "single-row-details": (r) => ({
    next: tablesIn(r.current).some((t) => {
      const keyValue = t.header.length === 2 && norm(t.header[0]!) === "property";
      if (keyValue) return t.rows.length > 0 && hasLabelRow(r.next, t.rows[0]![0]!);
      return (
        t.rows.length === 1 &&
        t.header.length >= 2 &&
        !hasPlainTable(r.next, t) &&
        hasLabelRow(r.next, t.header[0]!)
      );
    }),
  }),
  "empty-state": (r) => ({
    next:
      /^ {2}No [A-Za-z]/m.test(r.next) &&
      (tablesIn(r.current).some((t) => t.rows.length === 0) || /^\[\]$/m.test(r.current)),
    current: /^\s*No [a-z]/im.test(r.current),
  }),
  "status-dot": (r) => ({
    next: /● [A-Z][a-z]+\b(?! \/ ○)/.test(r.next),
    current: /\b[A-Z]+_[A-Z_]+\b/.test(r.current),
  }),
  "yes-no": (r) => ({
    next: /\S {2,}(Yes|No|Enabled)\s*$/m.test(r.next),
    current: /(\|\s*|: )(true|false)\s*(\||$)/m.test(r.current),
  }),
  "relative-time": (r) => ({
    next: /\b\d+(mo|y|w|d|h|m|s) ago\b|\S {2,}\d+(mo|y|w|d|h)\s*$/m.test(r.next),
    current: /\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(r.current),
  }),
  "next-step-hint": (r) => ({
    next: /^ {2}(?!See what went wrong|Update to get)[^\n]+:\n {4}supabase /m.test(r.next),
  }),
  "config-diff": (r) => ({ next: /^ {2}\d+ changes? to push$|^ {2}Up to date {2,}/m.test(r.next) }),
  "warning-mark": (r) => ({
    next: /^! /m.test(r.next),
    current: /^(Note|WARNING):/m.test(r.current),
  }),
  "update-notice": (r) => ({
    next: /is available\. You have /.test(r.next),
    current: /A new version of Supabase CLI is available/.test(r.current),
  }),
  "debug-under-step": (r) => ({
    next: r.args.includes("--debug") && /^ {2}\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d HTTP /m.test(r.next),
  }),
  "prompt-style": (r) => ({ next: /^\? /m.test(r.next), current: /◆/.test(r.current) }),
  "gap-no-outcome": (r) => ({
    next: success(r) && changesSomething(r) && !outcomeLine.test(r.next),
  }),
  "gap-raw-api-error": (r) => ({
    next: r.nextExit !== 0 && /status \d{3}/.test(r.current) && !/The API returned/.test(r.next),
  }),
  "gap-no-opening": (r) => ({ next: r.next.trim() !== "" && !/^➜ /m.test(r.next) }),
};

export interface DetectedCommand {
  readonly patterns: string[];
  readonly gained: string[];
  /** Records (cards) in this command showing each pattern. */
  readonly counts: Record<string, number>;
}

/** Per command: which patterns its records show, and which of those the current look never did. */
export function detectChanges(
  file: ChangesFile,
  records: readonly TextRecord[],
): Map<string, DetectedCommand> {
  const byCommand = new Map<string, TextRecord[]>();
  for (const r of records) byCommand.set(r.command, [...(byCommand.get(r.command) ?? []), r]);
  const out = new Map<string, DetectedCommand>();
  for (const [command, recs] of byCommand) {
    const patterns: string[] = [];
    const gained: string[] = [];
    const counts: Record<string, number> = {};
    for (const p of file.patterns) {
      const detect = detectors[p.id];
      if (!detect) continue;
      const hits = recs.map(detect);
      const n = hits.filter((h) => h.next).length;
      if (n === 0) continue;
      patterns.push(p.id);
      counts[p.id] = n;
      if (p.trackGained && !hits.some((h) => h.current)) gained.push(p.id);
    }
    out.set(command, { patterns, gained, counts });
  }
  return out;
}
