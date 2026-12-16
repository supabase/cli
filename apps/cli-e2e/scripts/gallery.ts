/* oxlint-disable effecttsgo/global-console, effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/process-env, effecttsgo/new-promise -- standalone Bun dev script for the output gallery, not CLI runtime code */
/* Builds a single HTML page from the records written by an e2e run with CLI_GALLERY_DIR set.
   Usage: bun scripts/gallery.ts <records-dir> <out.html> [--write-changes]
   Reads gallery-changes.json (or GALLERY_CHANGES) to show what the next look changes;
   --write-changes saves the patterns detected in these records back into that file. */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ChangesFile, type TextRecord, detectChanges } from "./gallery-changes.ts";

/** Width of the pseudo-terminal the gallery captures in; override with GALLERY_COLUMNS. */
const GALLERY_COLUMNS = Number(process.env["GALLERY_COLUMNS"]) || 160;

interface RunResult {
  /** Journey captures only: the screen as it stood when each prompt was answered. */
  prompts?: string[];
  /** Outcome captures only: each question (when its key was sent) and wait, by output length. */
  steps?: Array<{ kind: "question" | "wait"; at: number; key?: string }>;
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  error?: string;
}

interface GalleryRecord {
  suite: string;
  test: string;
  slug: string;
  file: string;
  args: string[];
  piped: RunResult | null;
  tty: RunResult;
  /** The terminal run with `SUPABASE_UI=next`; absent in records captured before both looks. */
  ttyNext?: RunResult;
  /** The next look with the alternative sets (heavy glyphs, brand colours, dots, radio picker). */
  ttyNextAlt?: RunResult;
}

/* ---------- minimal terminal emulator ---------- */

interface Style {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strike: boolean;
  hidden: boolean;
}

interface Cell {
  ch: string;
  style: Style;
}

/* The 16 theme colours are CSS variables so the page's light and dark palettes can redefine them. */
const BASE16 = Array.from({ length: 16 }, (_, n) => `var(--ansi-${n})`);

function color256(n: number): string {
  if (n < 16) return BASE16[n]!;
  if (n < 232) {
    const i = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    return `rgb(${steps[Math.floor(i / 36)]},${steps[Math.floor(i / 6) % 6]},${steps[i % 6]})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

const defaultStyle = (): Style => ({
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
  strike: false,
  hidden: false,
});

class Terminal {
  lines: Cell[][] = [[]];
  row = 0;
  col = 0;
  style = defaultStyle();
  saved: [number, number] = [0, 0];

  constructor(
    readonly cols: number,
    readonly rows: number,
  ) {}

  get top(): number {
    return Math.max(0, this.lines.length - this.rows);
  }

  line(r: number): Cell[] {
    while (this.lines.length <= r) this.lines.push([]);
    return this.lines[r]!;
  }

  put(ch: string) {
    if (this.col >= this.cols) {
      this.col = 0;
      this.row++;
    }
    const l = this.line(this.row);
    while (l.length < this.col) l.push({ ch: " ", style: defaultStyle() });
    l[this.col] = { ch, style: { ...this.style } };
    this.col++;
  }

  sgr(params: number[]) {
    if (params.length === 0) params = [0];
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (p === 0) this.style = defaultStyle();
      else if (p === 1) this.style.bold = true;
      else if (p === 2) this.style.dim = true;
      else if (p === 3) this.style.italic = true;
      else if (p === 4) this.style.underline = true;
      else if (p === 7) this.style.inverse = true;
      else if (p === 8) this.style.hidden = true;
      else if (p === 28) this.style.hidden = false;
      else if (p === 9) this.style.strike = true;
      else if (p === 22) this.style.bold = this.style.dim = false;
      else if (p === 23) this.style.italic = false;
      else if (p === 24) this.style.underline = false;
      else if (p === 27) this.style.inverse = false;
      else if (p === 29) this.style.strike = false;
      else if (p >= 30 && p <= 37) this.style.fg = BASE16[p - 30]!;
      else if (p >= 90 && p <= 97) this.style.fg = BASE16[p - 90 + 8]!;
      else if (p === 39) this.style.fg = null;
      else if (p >= 40 && p <= 47) this.style.bg = BASE16[p - 40]!;
      else if (p >= 100 && p <= 107) this.style.bg = BASE16[p - 100 + 8]!;
      else if (p === 49) this.style.bg = null;
      else if (p === 38 || p === 48) {
        let c: string | null = null;
        if (params[i + 1] === 5) {
          c = color256(params[i + 2] ?? 0);
          i += 2;
        } else if (params[i + 1] === 2) {
          c = `rgb(${params[i + 2] ?? 0},${params[i + 3] ?? 0},${params[i + 4] ?? 0})`;
          i += 4;
        }
        if (p === 38) this.style.fg = c;
        else this.style.bg = c;
      }
    }
  }

  csi(raw: string, final: string) {
    const priv = raw.startsWith("?");
    const params = (priv ? raw.slice(1) : raw).split(";").map((s) => (s === "" ? NaN : Number(s)));
    const n = (i: number, d = 1) =>
      Number.isNaN(params[i]!) || params[i] === undefined ? d : params[i]!;
    if (priv) return;
    switch (final) {
      case "A":
        this.row = Math.max(this.top, this.row - n(0));
        break;
      case "B":
      case "E":
        this.row += n(0);
        if (final === "E") this.col = 0;
        break;
      case "F":
        this.row = Math.max(this.top, this.row - n(0));
        this.col = 0;
        break;
      case "C":
        this.col = Math.min(this.cols - 1, this.col + n(0));
        break;
      case "D":
        this.col = Math.max(0, this.col - n(0));
        break;
      case "G":
        this.col = Math.max(0, n(0) - 1);
        break;
      case "H":
      case "f":
        this.row = this.top + n(0) - 1;
        this.col = n(1) - 1;
        break;
      case "K": {
        const l = this.line(this.row);
        const mode = n(0, 0);
        if (mode === 0) l.length = Math.min(l.length, this.col);
        else if (mode === 1)
          for (let c = 0; c <= this.col && c < l.length; c++)
            l[c] = { ch: " ", style: defaultStyle() };
        else l.length = 0;
        break;
      }
      case "J": {
        const mode = n(0, 0);
        if (mode === 0) {
          this.line(this.row).length = Math.min(this.line(this.row).length, this.col);
          this.lines.length = this.row + 1;
        } else if (mode === 2 || mode === 3) {
          for (let r = this.top; r < this.lines.length; r++) this.lines[r] = [];
        }
        break;
      }
      case "m":
        this.sgr(params.map((p) => (Number.isNaN(p) ? 0 : p)));
        break;
      default:
        break;
    }
  }

  write(data: string) {
    const chars = Array.from(data);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      if (ch === "\x1b") {
        const next = chars[i + 1];
        if (next === "[") {
          let j = i + 2;
          let raw = "";
          while (j < chars.length && !/[@-~]/.test(chars[j]!)) raw += chars[j++];
          this.csi(raw, chars[j] ?? "");
          i = j;
        } else if (next === "]") {
          let j = i + 2;
          while (
            j < chars.length &&
            chars[j] !== "\x07" &&
            !(chars[j] === "\x1b" && chars[j + 1] === "\\")
          )
            j++;
          i = chars[j] === "\x07" ? j : j + 1;
        } else if (next === "7") {
          this.saved = [this.row, this.col];
          i++;
        } else if (next === "8") {
          [this.row, this.col] = this.saved;
          i++;
        } else {
          i++;
        }
      } else if (ch === "\r") this.col = 0;
      else if (ch === "\n") this.row++;
      else if (ch === "\b") this.col = Math.max(0, this.col - 1);
      else if (ch === "\t") this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
      else if (ch < " " || ch === "\x7f") continue;
      else this.put(ch);
      this.line(this.row);
    }
  }

  /** The screen as plain text, for comparing the two looks. */
  toText(): string {
    const out = this.lines.map((l) =>
      l
        .map((cell) => (cell.style.hidden ? " " : cell.ch))
        .join("")
        .trimEnd(),
    );
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out.join("\n");
  }

  /** Renders the screen as HTML; `mark` wraps one stretch of cells on one line in a `.mark` span. */
  toHtml(mark?: { line: number; start: number; end: number }): string {
    const out = this.lines.map((l, row) => {
      let html = "";
      let cur = "";
      let buf = "";
      const flush = () => {
        if (buf) html += cur ? `<span style="${cur}">${esc(buf)}</span>` : esc(buf);
        buf = "";
      };
      l.forEach((cell, col) => {
        if (mark && row === mark.line && (col === mark.start || col === mark.end)) {
          flush();
          html += col === mark.start ? '<span class="mark">' : "</span>";
        }
        const css = styleCss(cell.style);
        if (css !== cur) {
          flush();
          cur = css;
        }
        buf += cell.style.hidden ? " " : cell.ch;
      });
      flush();
      if (mark && row === mark.line && mark.end >= l.length && mark.start < l.length)
        html += "</span>";
      return html;
    });
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
    return out.join("\n");
  }
}

function styleCss(s: Style): string {
  let fg = s.fg;
  let bg = s.bg;
  if (s.inverse) [fg, bg] = [bg ?? "var(--term-bg)", fg ?? "var(--term-fg)"];
  const parts: string[] = [];
  if (fg) parts.push(`color:${fg}`);
  if (bg) parts.push(`background:${bg}`);
  if (s.bold) parts.push("font-weight:700");
  if (s.dim) parts.push("opacity:.6");
  if (s.italic) parts.push("font-style:italic");
  const deco = [s.underline && "underline", s.strike && "line-through"].filter(Boolean);
  if (deco.length) parts.push(`text-decoration:${deco.join(" ")}`);
  return parts.join(";");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderTty(raw: string): string {
  const t = new Terminal(GALLERY_COLUMNS, 50);
  t.write(raw);
  return t.toHtml();
}

function ttyText(raw: string): string {
  const t = new Terminal(GALLERY_COLUMNS, 50);
  t.write(raw);
  return t.toText();
}

/* ---------- page ---------- */

function isJson(args: string[]): boolean {
  return args.some(
    (a, i) =>
      a === "--output=json" ||
      a === "-o=json" ||
      ((a === "--output" || a === "-o") && args[i + 1] === "json"),
  );
}

function isHelp(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

function kindOf(args: string[]): "help" | "json" | "interactive" {
  return isHelp(args) ? "help" : isJson(args) ? "json" : "interactive";
}

function shellQuote(a: string): string {
  return /^[\w./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

function prettyJson(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

function exitBadge(r: RunResult | null, label: string): string {
  if (!r) return `<span class="badge err">${label}: no result</span>`;
  if (r.error) return `<span class="badge err">${label}: ${esc(r.error)}</span>`;
  if (r.timedOut) return `<span class="badge warn">${label}: timed out (killed)</span>`;
  return `<span class="badge ${r.exitCode === 0 ? "ok" : "err"}">${label} exit ${r.exitCode}</span>`;
}

function seconds(r: RunResult | null): string {
  const ms = (r as { durationMs?: number } | null)?.durationMs;
  return ms === undefined ? "" : ` (${(ms / 1000).toFixed(3)}s)`;
}

/** How a key press reads: arrows and Enter as glyphs, typed text as itself. */
function keyCaps(key: string): string {
  const parts: string[] = [];
  let text = "";
  const flush = () => {
    if (text) parts.push(`<span class="typed">${esc(text)}</span>`);
    text = "";
  };
  const names: Record<string, string> = {
    "\x1b[A": "↑",
    "\x1b[B": "↓",
    "\r": "enter",
    "\x03": "Ctrl-C",
    "\x1b": "Esc",
  };
  for (let i = 0; i < key.length;) {
    const special = Object.keys(names).find((n) => key.startsWith(n, i));
    if (special) {
      flush();
      parts.push(`<span class="key">${names[special]}</span>`);
      i += special.length;
    } else {
      text += key[i];
      i += 1;
    }
  }
  flush();
  return parts.join("");
}

/** The last lines of the screen as it stood after `raw`: enough to show the question or spinner. */
function screenTail(raw: string, lines = 12): string {
  const rows = renderTty(raw).split("\n");
  while (
    rows.length > 0 &&
    rows
      .at(-1)!
      .replace(/<[^>]+>/g, "")
      .trim() === ""
  )
    rows.pop();
  return rows.slice(-lines).join("\n");
}

/** Where the redraw that `at` falls in finishes: a wait is captured between output chunks, often
    just after a spinner clears its line, so read on to the next cursor move once text is drawn. */
function frameEnd(raw: string, at: number): number {
  const move = new RegExp(`^(\r|${String.fromCharCode(27)}\\[[0-9;?]*[ABCDGHJK])`);
  let drawn = false;
  for (let i = at; i < raw.length && i < at + 2000; i++) {
    const rest = raw.slice(i, i + 16);
    const m = move.exec(rest);
    if (m) {
      if (drawn) return i;
      i += m[0].length - 1;
    } else if (raw[i] !== String.fromCharCode(27) && raw[i]! >= " ") {
      drawn = true;
    }
  }
  return at;
}

/** The screen as it stood at one step: whole for the first, its last lines after that. */
function stepScreen(run: RunResult, i: number): string {
  const step = run.steps?.[i];
  if (!step) return "";
  const at = step.kind === "wait" ? frameEnd(run.stdout, step.at) : step.at;
  return i === 0 ? renderTty(run.stdout.slice(0, at)) : screenTail(run.stdout.slice(0, at));
}

/** What happens between two screens: the key pressed at a question, or the wait. */
function stepDivider(run: RunResult, i: number): string {
  const step = run.steps![i]!;
  const at = step.kind === "wait" ? frameEnd(run.stdout, step.at) : step.at;
  const lines = ttyText(run.stdout.slice(0, at))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const label = step.kind === "question" ? userAction(step.key ?? "", lines) : waitPhrase(lines);
  return `<div class="step-row ${step.kind}"><span class="step-label">${label}</span></div>`;
}

const cap = (name: string) => `<span class="key">${esc(name)}</span>`;

/** What the user does at a question, in words, with every key that gives the same answer. */
function userAction(key: string, lines: ReadonlyArray<string>): string {
  // A yes/no prompt shows its default with a filled dot: "○ Yes / ● No".
  const choice = lines.findLast((l) => /Yes\s*\/\s*.*No/.test(l)) ?? "";
  const defaultYes = /[●◉■]\s*Yes/.test(choice);
  if (choice && (key === "y" || key === "n")) {
    const yes = key === "y";
    const other =
      yes === defaultYes ? `${cap("enter")}` : `${cap(yes ? "←" : "→")} then ${cap("enter")}`;
    return `User presses ${cap(key)}, or ${other}`;
  }
  // Anything else: typed text and named keys, in the order they were sent.
  const names: Record<string, string> = {
    "\x1b[A": "↑",
    "\x1b[B": "↓",
    "\r": "enter",
    "\x03": "ctrl-c",
    "\x1b": "esc",
  };
  const parts: string[] = [];
  let text = "";
  const flush = () => {
    if (text) parts.push(`types ${cap(text)}`);
    text = "";
  };
  let pressed: string[] = [];
  const flushKeys = () => {
    if (pressed.length) parts.push(`presses ${pressed.map(cap).join(" then ")}`);
    pressed = [];
  };
  for (let i = 0; i < key.length;) {
    const special = Object.keys(names).find((n) => key.startsWith(n, i));
    if (special) {
      flush();
      pressed.push(names[special]!);
      i += special.length;
    } else {
      flushKeys();
      text += key[i];
      i += 1;
    }
  }
  flush();
  flushKeys();
  return `User ${parts.join(" then ")}`;
}

/** A wait in plain words: the line the spinner was showing, without the spinner. */
function waitPhrase(lines: ReadonlyArray<string>): string {
  const line = (lines.at(-1) ?? "").replace(/^[^\p{L}\p{N}]+/u, "").replace(/\.{3}$|…$/, "");
  return line ? `Waits: ${esc(line)}` : "Waits";
}

/** A terminal slice under the first one: same box, no window chrome or command line. */
function terminalSlice(html: string, set: string): string {
  return `<div class="look${set === "" ? "" : ` set-${set}`}"><div class="term cont"><pre>${html}</pre></div></div>`;
}

/** One outcome in each look, as rows: each step's screen, then what happened, down to the end. */
function flowRows(
  rec: GalleryRecord,
  looks: ReadonlyArray<readonly [RunResult, string, string]>,
): string {
  const lead = (looks.find(([, , set]) => set === "ours") ?? looks[0]!)[0];
  const steps = lead.steps ?? [];
  if (steps.length === 0)
    return `<div class="looks">${looks.map(([run, label, set]) => terminal(rec, run, label, set)).join("")}</div>`;
  const rows = steps.map(
    (step, i) =>
      `<div class="looks">${looks
        .map(([run, label, set]) =>
          i === 0
            ? terminal(rec, run, label, set, stepScreen(run, 0))
            : terminalSlice(stepScreen(run, i), set),
        )
        .join("")}</div>${stepDivider(lead, i)}`,
  );
  const end = `<div class="looks">${looks.map(([run, , set]) => terminalSlice(renderTty(run.stdout), set)).join("")}</div>`;
  return `<div class="flow-steps">${rows.join("")}${end}</div>`;
}

/** One terminal pane showing `run`, or piped JSON for a `--output json` card. */
function terminal(
  rec: GalleryRecord,
  run: RunResult,
  label: string,
  set = "",
  screen?: string,
): string {
  const json = isJson(rec.args);
  const pane = json
    ? esc(prettyJson(rec.piped?.stdout ?? ""))
    : run.error
      ? esc(run.error)
      : (screen ?? renderTty(run.stdout));
  const cmd = ["supabase", ...rec.args].map(shellQuote).join(" ");
  const took = seconds(json ? rec.piped : run).trim();
  const dur = took
    ? `<span class="dur" title="How long the command took">${took.slice(1, -1)}</span>`
    : "";
  return `<div class="look${set === "" ? "" : ` set-${set}`}"><div class="look-label">${label}</div><div class="term"><div class="chrome"><i></i><i></i><i></i><span>my-app — zsh — 100×40</span></div>
    <div class="ctx">~/my-app git:(main)</div><div class="cmd warp">${esc(cmd)}${dur}</div><div class="cmd mac">you@Mac my-app % ${esc(cmd)}${dur}</div><pre>${pane}</pre></div></div>`;
}

/** One recorded e2e run, as the same collapsible section as an outcome: header, terminals, piped output. */
function card(rec: GalleryRecord, open = false): string {
  const json = isJson(rec.args);
  const piped = rec.piped;
  // JSON output is the same in both looks, so it gets one pane.
  const terms =
    json || rec.ttyNext === undefined
      ? terminal(rec, rec.tty, "")
      : terminal(rec, rec.tty, "Current") +
        (rec.ttyNextAlt === undefined
          ? terminal(rec, rec.ttyNext, "Next")
          : terminal(rec, rec.ttyNext, "Next", "ours") +
            terminal(rec, rec.ttyNextAlt, "Next", "alt"));
  const nextBadge = rec.ttyNext === undefined || json ? "" : ` ${exitBadge(rec.ttyNext, "next")}`;
  const end = ENDINGS[cardOrder(rec) === 4 ? "failed" : "done"];
  const title = [...commandOf(rec).split(" "), rec.test].map(esc).join(" · ");
  const raw = (label: string, text: string) =>
    text.trim() ? `<div class="label">${label}</div><pre class="raw">${esc(text)}</pre>` : "";
  const pipedBody =
    raw("stdout", piped?.stdout ?? "") + raw("stderr", piped?.stderr ?? "") ||
    `<div class="label">no output</div>`;
  return `<details class="outcome card" data-kind="${kindOf(rec.args)}"${open ? " open" : ""}><summary class="outcome-head"><span class="end ${end.tone}">${end.glyph}</span><span class="outcome-title">${title}</span><span class="head-meta">${exitBadge(rec.tty, "tty")}${nextBadge} ${exitBadge(piped, "piped")} <span class="file">${esc(rec.file)}</span></span></summary>
  <div class="looks">${terms}</div>
  <div class="step-row"><span class="step-label">Piped, as a script or agent sees it</span></div>
  <div class="piped">${pipedBody}</div>
</details>`;
}

/* Within a command: --help, then successful runs, JSON, --debug, and failures last. */
function cardOrder(rec: GalleryRecord): number {
  if (isHelp(rec.args)) return 0;
  const result = isJson(rec.args) ? rec.piped : rec.tty;
  if (result === null || result.error !== undefined || result.timedOut || result.exitCode !== 0) {
    return 4;
  }
  if (rec.args.includes("--debug")) return 3;
  return isJson(rec.args) ? 2 : 1;
}

/* One section per command: e2e describe names ("orgs:list", "db push") and --help paths share a key. */
function commandOf(rec: GalleryRecord): string {
  if (isHelp(rec.args))
    return rec.args.filter((a) => a !== "--help" && a !== "-h").join(" ") || "supabase";
  return (rec.suite || rec.file).replace(/:/g, " ");
}

const cliArgs = process.argv.slice(2);
const writeChanges = cliArgs.includes("--write-changes");
const [recordsDir, outFile] = cliArgs.filter((a) => !a.startsWith("--"));
if (!recordsDir || !outFile) {
  console.error("usage: bun scripts/gallery.ts <records-dir> <out.html>");
  process.exit(1);
}

const records: GalleryRecord[] = readdirSync(recordsDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(join(recordsDir, f), "utf8")) as GalleryRecord)
  .sort(
    (a, b) =>
      commandOf(a).localeCompare(commandOf(b)) ||
      cardOrder(a) - cardOrder(b) ||
      a.test.localeCompare(b.test),
  );

const groups = new Map<string, GalleryRecord[]>();
for (const r of records) {
  const key = commandOf(r);
  groups.set(key, [...(groups.get(key) ?? []), r]);
}

const count = (kind: string) => records.filter((r) => kindOf(r.args) === kind).length;
const jsonCount = count("json");
const sectionId = (suite: string) =>
  `s-${suite.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
interface NavNode {
  readonly name: string;
  readonly path: string;
  readonly children: Map<string, NavNode>;
}
/* ---------- every outcome of one command, captured by gallery-flows.ts ---------- */

interface FlowVariant {
  label: string;
  /** Set when this outcome ran with its own arguments, such as one left out to be asked. */
  args?: string[];
  note: string | null;
  keys: string[];
  ending: "done" | "cancelled" | "failed" | "blocked";
  tty?: RunResult;
  ttyNext?: RunResult;
  ttyNextAlt?: RunResult;
  /** A piped run with the agent marker set, standing in for a coding agent. */
  agent?: RunResult;
}

interface FlowRecord {
  command: string;
  args: string[];
  variants: FlowVariant[];
}

const flowsDir = join(recordsDir, "flows");
const flows = new Map<string, FlowRecord>(
  (existsSync(flowsDir) ? readdirSync(flowsDir) : [])
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(flowsDir, f), "utf8")) as FlowRecord)
    .map((flow) => [flow.command, flow]),
);
for (const command of flows.keys()) if (!groups.has(command)) groups.set(command, []);

const ENDINGS = {
  done: { glyph: "✓", tone: "ok" },
  cancelled: { glyph: "–", tone: "muted" },
  failed: { glyph: "✗", tone: "err" },
  blocked: { glyph: "!", tone: "warn" },
} as const;

const NOTE_ARROW = `<svg class="note-arrow" viewBox="0 0 60 40" aria-hidden="true"><path d="M58 4 C 40 6, 30 20, 8 30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M16 22 L 7 31 L 19 34" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function flowPanel(flow: FlowRecord, v: FlowVariant, open: boolean): string {
  const title = [...flow.command.split(" "), v.label].map(esc).join(" · ");
  const end = ENDINGS[v.ending];
  const args = v.args ?? flow.args;
  const rec = { args: args.slice(1), piped: v.agent ?? null } as GalleryRecord;
  const body = v.agent
    ? `<div class="looks"><div class="look"><div class="look-label">Agent (stdout)</div><div class="term"><div class="chrome"><i></i><i></i><i></i><span>agent</span></div><div class="cmd warp">${esc(args.join(" "))}</div><div class="cmd mac">$ ${esc(args.join(" "))}</div><pre>${esc(prettyJson(v.agent.stdout))}</pre></div></div></div>`
    : flowRows(rec, [
        [v.tty!, "Current", ""],
        [v.ttyNext!, "Next", "ours"],
        ...(v.ttyNextAlt ? [[v.ttyNextAlt, "Next", "alt"] as const] : []),
      ]);
  const keys = v.keys.length
    ? `<span class="tl-keys">presses ${v.keys.map((k) => `<span class="press">${keyCaps(k)}</span>`).join("")}</span>`
    : "";
  const waits = (v.ttyNext?.steps ?? []).filter((s) => s.kind === "wait").length;
  const waitChip = waits ? `<span class="tl-keys">· waits</span>` : "";
  const note = v.note ? `<div class="note">${NOTE_ARROW}<span>${esc(v.note)}</span></div>` : "";
  return `<details class="outcome"${open ? " open" : ""}><summary class="outcome-head"><span class="end ${end.tone}">${end.glyph}</span><span class="outcome-title">${title}</span>${keys}${waitChip}</summary>${note}${body}</details>`;
}

function flowBox(command: string): string {
  const flow = flows.get(command);
  if (!flow) return "";
  // The first outcome of the command opens; every other section starts closed.
  const asks = flow.variants.some((v) => v.keys.length > 0);
  return `<div class="card flowcard" data-kind="interactive"><div class="head"><div class="title">Every outcome</div><div class="meta"><span class="file">${flow.variants.length} runs against a fake API${asks ? " · each question and wait is shown as a step" : ""} · ${esc(flow.args.join(" "))}</span></div></div>
<div class="outcomes">${flow.variants.map((v, i) => flowPanel(flow, v, i === 0)).join("")}</div></div>`;
}

const sortedGroups = [...groups].sort(([a], [b]) => a.localeCompare(b));
groups.clear();
for (const [key, recs] of sortedGroups) groups.set(key, recs);

const navRoot: NavNode = { name: "", path: "", children: new Map() };
for (const command of groups.keys()) {
  let node = navRoot;
  for (const word of command.split(" ")) {
    const path = node.path ? `${node.path} ${word}` : word;
    if (!node.children.has(word))
      node.children.set(word, { name: word, path, children: new Map() });
    node = node.children.get(word)!;
  }
}
const navLink = (node: NavNode, depth: number): string => {
  const recs = groups.get(node.path);
  const pad = depth === 0 ? "" : `style="padding-left:8px"`;
  return recs
    ? `<a href="#${sectionId(node.path)}" data-section="${sectionId(node.path)}" data-path="${esc(node.path)}" ${pad}>${esc(node.name)}<span>${recs.length}</span></a>`
    : `<div class="label" ${pad}>${esc(node.name)}</div>`;
};
const renderNav = (node: NavNode, depth: number): string =>
  [...node.children.values()]
    .map((child) =>
      child.children.size === 0
        ? navLink(child, depth)
        : `<div class="branch">${navLink(child, depth)}${renderNav(child, depth + 1)}</div>`,
    )
    .join("\n");
const nav = renderNav(navRoot, 0);
const featureNav = () => {
  if (!changesFile) return "";
  const links = (kind: string) =>
    changesFile.patterns
      .filter((p) => p.kind === kind)
      .map((p) => `<a href="#p-${p.id}" data-pattern="p-${p.id}">${esc(p.name)}</a>`)
      .join("");
  return `<div class="label">Standards</div>${links("standard")}<div class="label">Gaps still to close</div>${links("gap")}<a href="#by-command" data-pattern="by-command">By command</a>`;
};

/* ---------- what the next look changes ---------- */

const changesPath =
  process.env["GALLERY_CHANGES"] ?? join(import.meta.dir, "..", "gallery-changes.json");
const changesFile: ChangesFile | null = existsSync(changesPath)
  ? (JSON.parse(readFileSync(changesPath, "utf8")) as ChangesFile)
  : null;
const textRecords: TextRecord[] = records
  .filter((r) => kindOf(r.args) === "interactive" && r.ttyNext !== undefined && !r.tty.error)
  .map((r) => ({
    command: commandOf(r),
    args: r.args,
    current: ttyText(r.tty.stdout),
    next: ttyText(r.ttyNext!.stdout),
    currentExit: r.tty.exitCode,
    nextExit: r.ttyNext!.exitCode,
  }));
const detected = changesFile ? detectChanges(changesFile, textRecords) : new Map();
const patternById = new Map((changesFile?.patterns ?? []).map((p) => [p.id, p]));
const notesOf = (command: string) => changesFile?.commands[command]?.notes ?? [];

if (changesFile && writeChanges) {
  const commands: ChangesFile["commands"] = {};
  for (const command of [...detected.keys()].sort((a, b) => a.localeCompare(b))) {
    const d = detected.get(command)!;
    commands[command] = { patterns: d.patterns, gained: d.gained, notes: notesOf(command) };
  }
  writeFileSync(changesPath, `${JSON.stringify({ ...changesFile, commands }, null, 2)}\n`);
  console.log(`wrote ${changesPath}: ${Object.keys(commands).length} commands`);
}

const chip = (id: string, isNew: boolean) => {
  const p = patternById.get(id);
  if (!p) return "";
  return `<a class="chip ${p.kind}" href="#p-${id}" data-to-changes title="${esc(p.description)}">${esc(p.name)}${isNew ? "<b>new</b>" : ""}</a>`;
};

function changesBox(command: string): string {
  const d = detected.get(command);
  const notes = notesOf(command);
  if (!d && notes.length === 0) return "";
  const ids: string[] = d?.patterns ?? [];
  const chips = ids.map((id) => chip(id, d!.gained.includes(id))).join("");
  const list = notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "";
  return `<div class="changes"><div class="changes-label">What changed in the next look</div><div class="chips">${chips}</div>${list}</div>`;
}

/** Renders a capture with the first line matching `focus` wrapped in a `.mark` span. */
function renderMarked(raw: string, focus: RegExp, point: "line" | "icon" = "line"): string {
  const t = new Terminal(GALLERY_COLUMNS, 50);
  t.write(raw);
  const text = t.toText().split("\n");
  const line = text.findIndex((l) => focus.test(l));
  const match = line === -1 ? null : text[line]!.match(focus);
  if (!match || match.index === undefined) return t.toHtml();
  const lineText = text[line]!;
  const start = lineText.length - lineText.trimStart().length;
  return t.toHtml({ line, start, end: point === "icon" ? start + 1 : lineText.trimEnd().length });
}

/** The text length of each screen line, so a note can sit in the blank space beside them. */
function lineWidths(raw: string): string {
  return JSON.stringify(
    ttyText(raw)
      .split("\n")
      .map((line) => line.trimEnd().length),
  );
}

/** The first capture of a command using the pattern where both looks show it. */
function exampleFor(
  focus: { current: string; next: string },
  commands: ReadonlyArray<string>,
): GalleryRecord | undefined {
  const current = new RegExp(focus.current, "m");
  const next = new RegExp(focus.next, "m");
  for (const command of commands) {
    const hit = (groups.get(command) ?? []).find(
      (r) =>
        kindOf(r.args) === "interactive" &&
        r.ttyNext !== undefined &&
        current.test(ttyText(r.tty.stdout)) &&
        next.test(ttyText(r.ttyNext.stdout)),
    );
    if (hit) return hit;
  }
  return undefined;
}

/** A focused pane: the real capture, with the run's command line and time. */
function focusedTerminal(
  rec: GalleryRecord,
  run: RunResult,
  label: string,
  focus: string,
  point: "line" | "icon" = "line",
): string {
  const cmd = ["supabase", ...rec.args].map(shellQuote).join(" ");
  const took = seconds(run).trim();
  const dur = took ? `<span class="dur">${took.slice(1, -1)}</span>` : "";
  return `<div class="look"><div class="look-label">${label}</div><div class="term"><div class="chrome"><i></i><i></i><i></i><span>my-app — zsh</span></div>
    <div class="ctx">~/my-app git:(main)</div><div class="cmd warp">${esc(cmd)}${dur}</div><div class="cmd mac">you@Mac my-app % ${esc(cmd)}${dur}</div><pre data-widths="${lineWidths(run.stdout)}">\n${renderMarked(run.stdout, new RegExp(focus, "m"), point)}</pre></div></div>`;
}

function changesSummary(): string {
  if (!changesFile) return "";
  const usage = (id: string) =>
    [...detected]
      .filter(([, d]) => d.patterns.includes(id))
      .map(([command, d]) => ({ command, d }));
  const link = (command: string, isNew: boolean, cards: number) =>
    `<a href="#${sectionId(command)}" data-to-interactive class="${isNew ? "new" : ""}" title="${cards} card${cards === 1 ? "" : "s"}">${esc(command)}${isNew ? "<b>new</b>" : ""}</a>`;
  const commandList = (links: string[]) =>
    links.length <= 6
      ? `<div class="cmds">${links.join("")}</div>`
      : `<details class="cmds-more"><summary>Used by ${links.length} commands, such as ${links.slice(0, 4).join(", ")}</summary><div class="cmds">${links.join("")}</div></details>`;
  const example = (p: (typeof changesFile.patterns)[number], commands: string[]) => {
    const rec = p.focus ? exampleFor(p.focus, commands) : undefined;
    const pane =
      rec && p.focus
        ? focusedTerminal(rec, rec.ttyNext!, "", p.focus.next, p.point)
        : `<pre class="raw">${esc(p.after)}</pre>`;
    const note = p.note ? `<div class="note ex-note"><span>${esc(p.note)}</span></div>` : "";
    return `<div class="ex" data-point="${p.point ?? "line"}"><div class="ex-pane">${pane}</div>${note}</div>`;
  };
  const block = (p: (typeof changesFile.patterns)[number]) => {
    const used = usage(p.id);
    const gained = used.filter(({ d }) => d.gained.includes(p.id)).length;
    const cards = used.reduce((n, { d }) => n + (d.counts[p.id] ?? 0), 0);
    const counts = `${used.length} command${used.length === 1 ? "" : "s"} · ${cards} card${cards === 1 ? "" : "s"}${p.trackGained ? ` · new for ${gained}` : ""}`;
    return `<div class="pattern ${p.kind}" id="p-${p.id}"><h3>${esc(p.name)} <span>${counts}</span></h3><p>${esc(p.description)}</p>
${example(
  p,
  used.map(({ command }) => command),
)}
${commandList(used.map(({ command, d }) => link(command, d.gained.includes(p.id), d.counts[p.id] ?? 0)))}</div>`;
  };
  const standards = changesFile.patterns.filter((p) => p.kind === "standard");
  const gaps = changesFile.patterns.filter((p) => p.kind === "gap");
  const byCommand = [...groups.keys()]
    .filter((c) => detected.has(c))
    .map((c) => {
      const d = detected.get(c)!;
      const notes = notesOf(c);
      return `<div class="by-command"><a href="#${sectionId(c)}" data-to-interactive>${esc(c)}</a><div class="chips">${d.patterns.map((id: string) => chip(id, d.gained.includes(id))).join("")}</div>${notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</div>`;
    })
    .join("\n");
  return `<section id="s-changes" class="changes-summary"><h2>New features</h2>
<p class="intro">${standards.length} new standards and ${gaps.length} known gaps, found by comparing the current and next looks card by card. <b>new</b> marks commands where the current look did not do this at all.</p>
<h3 class="group">Standards</h3>${standards.map(block).join("\n")}
<h3 class="group">Gaps still to close</h3>${gaps.map(block).join("\n")}
<h3 class="group" id="by-command">By command</h3>${byCommand}</section>`;
}

const sections = [...groups]
  .map(
    ([suite, recs]) =>
      `<section id="${sectionId(suite)}"><h2>${esc(suite)}<button class="openall" type="button">Open all</button></h2>${changesBox(suite)}<div class="grid">${flowBox(suite)}${recs.length ? `<div class="group runs"><div class="head"><div class="title">Recorded runs</div><div class="meta"><span class="file">${recs.length} e2e test${recs.length === 1 ? "" : "s"} against replayed API responses</span></div></div><div class="outcomes">${recs.map((r, i) => card(r, !flows.has(suite) && i === 0)).join("\n")}</div></div>` : ""}</div></section>`,
  )
  .join("\n");

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Supabase CLI output gallery</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400..600&family=Manrope:wght@500..700&family=Source+Code+Pro:wght@400..600&display=swap">
<style>
:root{--font-sans:Inter,system-ui,"Helvetica Neue",Helvetica,Arial,sans-serif;--font-heading:Manrope,system-ui,"Helvetica Neue",Helvetica,Arial,sans-serif;--font-mono:"Source Code Pro","Office Code Pro",Menlo,monospace}
:root{color-scheme:dark;
--page:#111;--panel:#1a1a1a;--panel-border:#2c2c2c;--text:#ddd;--muted:#888;--faint:#777;--rule:#2a2a2a;
--btn:#222;--btn-border:#444;--accent:#3ecf8e;--accent-text:#111;
--term-bg:#0a0a0a;--term-fg:#e6e6e6;--term-border:#2a2a30;--cmd:#aaa;--chrome:#202026;--block-accent:#3d3d48;
--ok-bg:#1f3d2f;--ok:#7ee2b8;--err-bg:#4a1f1f;--err:#ff8a85;--warn-bg:#4a3d1f;--warn:#f0d58c;--kind-bg:#26304a;--kind:#8cc7ff;
--ansi-0:#3b3b3b;--ansi-1:#ff5f59;--ansi-2:#3ecf8e;--ansi-3:#e5c07b;--ansi-4:#61afef;--ansi-5:#c678dd;--ansi-6:#56b6c2;--ansi-7:#d0d0d0;
--ansi-8:#6b6b6b;--ansi-9:#ff8a85;--ansi-10:#7ee2b8;--ansi-11:#f0d58c;--ansi-12:#8cc7ff;--ansi-13:#dda6ee;--ansi-14:#86d6df;--ansi-15:#ffffff}
:root[data-theme=light]{color-scheme:light;
--page:#f7f7f5;--panel:#fff;--panel-border:#e2e2df;--text:#1c1c1c;--muted:#666;--faint:#888;--rule:#e2e2df;
--btn:#fff;--btn-border:#ccc;--accent:#1b9e6a;--accent-text:#fff;
--term-bg:#ffffff;--term-fg:#1c1c1c;--term-border:#dedee3;--cmd:#555;--chrome:#f1f1f4;--block-accent:#c9c9d2;
--ok-bg:#dff5ea;--ok:#13734c;--err-bg:#fde4e2;--err:#b42318;--warn-bg:#fdf1d8;--warn:#8a5a00;--kind-bg:#e3edff;--kind:#1f4fae;
--ansi-0:#1c1c1c;--ansi-1:#c62828;--ansi-2:#15803d;--ansi-3:#a16207;--ansi-4:#1d4ed8;--ansi-5:#9333ea;--ansi-6:#0e7490;--ansi-7:#6b6b6b;
--ansi-8:#8a8a8a;--ansi-9:#dc2626;--ansi-10:#16a34a;--ansi-11:#ca8a04;--ansi-12:#2563eb;--ansi-13:#a855f7;--ansi-14:#0891b2;--ansi-15:#1c1c1c}
body{background:var(--page);color:var(--text);font:14px/20px var(--font-sans);margin:0;display:grid;grid-template-columns:240px minmax(0,1fr)}
nav{position:sticky;top:0;height:100vh;overflow:auto;border-right:1px solid var(--rule);padding:16px 8px;box-sizing:border-box;font:12px/18px var(--font-mono)}
nav input{width:100%;box-sizing:border-box;margin:0 0 8px;padding:5px 8px;background:var(--panel);color:var(--text);border:1px solid var(--rule);border-radius:6px;font:inherit}
nav a{display:flex;justify-content:space-between;gap:8px;padding:3px 8px;border-radius:5px;color:var(--muted);text-decoration:none}
nav a:hover,nav a.here{color:var(--text);background:var(--panel)}
nav a span{color:var(--faint)}
nav a[hidden],nav .branch[hidden]{display:none}
.nav-main{display:grid;gap:2px;margin:0 0 16px;padding-bottom:12px;border-bottom:1px solid var(--rule)}
.nav-main button{display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border:0;border-radius:6px;background:none;color:var(--muted);font:500 14px/20px var(--font-sans);text-align:left;cursor:pointer}
.nav-main button span{font:12px var(--font-mono);color:var(--faint)}
.nav-main button:hover,.nav-main button.on{color:var(--text);background:var(--panel)}
body[data-filter=changes] .nav-outputs,body:not([data-filter=changes]) .nav-features{display:none}
.nav-features .label{margin-top:12px;font:500 11px/16px var(--font-mono);text-transform:uppercase;letter-spacing:.05em}
.nav-features a{font-family:var(--font-sans);font-size:13px}
body[data-filter=changes] .bar button[data-f],body[data-filter=changes] .bar .count{display:none}
body[data-filter=changes] .bar::before{content:"";flex:1}
nav a.off{pointer-events:none}
nav .branch>a,nav .branch>.label{color:var(--text)}
nav .label{padding:3px 8px;color:var(--faint)}
nav .branch>.branch,nav .branch>a,nav .branch>.label{}
nav .branch>:not(:first-child){margin-left:12px;border-left:1px solid var(--rule)}
main{padding:24px 64px;min-width:0}
section{scroll-margin-top:56px}
h1,h2,h3{font-family:var(--font-heading);font-weight:600}
h1{font-size:24px;line-height:32px;letter-spacing:-.025em;margin:0 0 8px}
.bar{position:sticky;top:0;background:var(--page);padding:10px 0;z-index:2;display:flex;gap:8px;align-items:center;border-bottom:1px solid var(--rule)}
.bar button{background:none;color:var(--muted);border:0;border-radius:0;padding:4px 2px;margin-right:10px;cursor:pointer;font:inherit}
.bar button.on{color:var(--text);box-shadow:inset 0 -2px 0 var(--text)}
.bar .count{color:var(--muted);margin-left:12px;flex:1}
h2{font-size:20px;line-height:28px;margin:64px 0 12px}
.grid{display:grid;grid-template-columns:minmax(0,1fr)}
.looks{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:56px}
.look{min-width:0}
body[data-sets="ours"] .look.set-alt,body[data-sets="alt"] .look.set-ours{display:none}
.look-label{font:500 12px/16px var(--font-mono);text-transform:uppercase;letter-spacing:.05em;color:var(--faint);margin:0 0 4px}
.look-label:empty{display:none}
.card{padding:24px 0;border-top:1px solid var(--rule)}
.head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:4px}
.title{font-weight:600}
.meta{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.badge{font:500 11px var(--font-mono);letter-spacing:.05em;padding:2px 6px;border-radius:4px;background:var(--btn)}
.badge.ok{background:var(--ok-bg);color:var(--ok)}.badge.err{background:var(--err-bg);color:var(--err)}.badge.warn{background:var(--warn-bg);color:var(--warn)}.badge.kind{background:var(--kind-bg);color:var(--kind)}
.file{color:var(--faint);font-size:11px}
.term{background:var(--term-bg);border-radius:8px;border:1px solid var(--term-border);overflow:hidden;padding:14px 0 8px}
.ctx{font:13px "JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;color:var(--faint);padding:0 16px 2px}
.cmd{font:700 13px "JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;color:var(--term-fg);padding:0 16px 10px}
pre{margin:0;padding:0 16px 6px;font:13px/1.4 "JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;color:var(--term-fg);white-space:pre;max-height:600px;overflow:auto}
.chrome{display:none;align-items:center;gap:7px;height:26px;padding:0 10px;background:var(--chrome);border-bottom:1px solid var(--term-border);position:relative;margin:-14px 0 8px}
.chrome i{width:11px;height:11px;border-radius:50%;background:#ff5f57}.chrome i:nth-child(2){background:#febc2e}.chrome i:nth-child(3){background:#28c840}
.chrome span{position:absolute;left:0;right:0;text-align:center;color:var(--muted);font:12px -apple-system,system-ui,sans-serif;pointer-events:none}
.cmd.mac{display:none}
body[data-term=macos] .term{border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.25)}
body[data-term=macos] .chrome{display:flex}
body[data-term=macos] .ctx,body[data-term=macos] .cmd.warp{display:none}
body[data-term=macos] .cmd.mac{display:block;font-weight:400;padding:0 10px 2px}
body[data-term=macos] .cmd,body[data-term=macos] pre{font-family:"SF Mono",Menlo,monospace;font-size:12px}
body[data-term=macos] pre{padding:0 10px 6px}
.term pre,body[data-term=macos] .term pre{padding-bottom:2.4em}
details{margin-top:8px}summary{cursor:pointer;color:var(--faint);font-size:11px}
.label{color:var(--faint);font:500 11px/16px var(--font-mono);text-transform:uppercase;letter-spacing:.05em;margin:6px 0 2px}
pre.raw{background:var(--term-bg);border-radius:6px;padding:10px 12px;max-height:300px}
.changes{margin:0 0 8px;padding:12px 14px;border:1px solid var(--rule);border-radius:8px;background:var(--panel)}
.changes-label{font:500 11px/16px var(--font-mono);text-transform:uppercase;letter-spacing:.05em;color:var(--faint);margin-bottom:6px}
.changes ul,.by-command ul{margin:8px 0 0;padding-left:18px;color:var(--text)}.changes li,.by-command li{margin:2px 0}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{font-size:12px;padding:2px 8px;border-radius:10px;background:var(--kind-bg);color:var(--kind);text-decoration:none;white-space:nowrap}
.chip.gap{background:var(--warn-bg);color:var(--warn)}
.chip b,.cmds b{font-size:10px;font-weight:700;margin-left:5px;padding:0 4px;border-radius:4px;background:var(--ok-bg);color:var(--ok);text-transform:uppercase}
.changes-summary h3.group{scroll-margin-top:56px;margin:40px 0 4px;font-size:16px;line-height:24px}
.changes-summary .intro{color:var(--muted)}
.pattern{padding:18px 0;border-top:1px solid var(--rule);scroll-margin-top:56px}
.pattern h3{margin:0 0 4px;font-size:14px;line-height:20px}.pattern h3 span{font:400 12px var(--font-sans);color:var(--faint);font-size:12px;margin-left:8px}
.pattern p{margin:0 0 8px;color:var(--muted);max-width:80ch}
.pattern .ba{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px}
.pattern .ba pre{max-height:none}
.cmds{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:10px;font:12px var(--font-mono)}
.cmds a{color:var(--muted);text-decoration:none}.cmds a:hover{color:var(--text)}
.by-command{padding:10px 0;border-top:1px solid var(--rule)}
.by-command>a{display:inline-block;margin-bottom:6px;color:var(--accent);font:500 13px var(--font-mono);text-decoration:none}
body:not([data-filter=changes]) .changes-summary{display:none}
body[data-filter=changes] main section:not(.changes-summary){display:none}
body[data-filter=json] .changes,body[data-filter=help] .changes{display:none}
${["interactive", "json", "help"].map((k) => `body[data-filter=${k}] .card:not([data-kind=${k}]),body[data-filter=${k}] section:not(:has(.card[data-kind=${k}])){display:none}`).join("\n")}
.ok{color:var(--ok)}.err{color:var(--err)}.muted{color:var(--muted)}.warn{color:var(--warn)}
.flowcard .outcomes{display:grid;gap:14px;margin-top:12px}
.outcome{border-top:1px solid var(--rule);padding-top:10px}
.outcome[open]{padding-bottom:18px}
summary.outcome-head{cursor:pointer;list-style:none}
summary.outcome-head::-webkit-details-marker{display:none}
summary.outcome-head::before{content:"▸";color:var(--faint);width:10px;font-size:11px}
.outcome[open]>summary.outcome-head::before{content:"▾"}
.openall{margin-left:12px;font-size:11px;vertical-align:middle}
.outcome.card{padding:10px 0 0}
.outcome.card[open]{padding-bottom:18px}
.head-meta{margin-left:auto;display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;text-transform:none;letter-spacing:0}
.head-meta .badge{font-size:10px;padding:1px 5px}
.piped .label{margin-top:2px}
.group.runs{padding:24px 0;border-top:1px solid var(--rule)}
.group .outcomes{display:grid;gap:14px;margin-top:12px}
.press{display:inline-flex;gap:3px;align-items:center;margin-right:6px}
.typed{font:500 11px var(--font-mono);color:var(--text);padding:1px 5px;border-radius:4px;background:var(--kind-bg)}
.step-row{display:flex;align-items:center;gap:10px;margin:10px 0}
.step-row::before,.step-row::after{content:"";flex:1;border-top:1px dashed var(--rule)}
.step-row::before{flex:0 0 24px}
.step-label{font:400 12.5px/22px var(--font-sans);color:var(--muted)}.step-label .key{margin:0 2px}
.step-row.wait .step-label{color:var(--warn)}
.term.cont{padding-top:10px}
.outcome-head{display:flex;align-items:center;gap:10px;margin-bottom:6px;font:500 12px/16px var(--font-mono);letter-spacing:.05em;text-transform:uppercase}
.outcome-head .end{width:18px;text-align:center}
.tl-keys{color:var(--faint);font:400 12px var(--font-sans);letter-spacing:0;text-transform:none;display:inline-flex;gap:4px;align-items:center}
.key{font:500 11px var(--font-mono);color:var(--text);padding:1px 7px;border:1px solid var(--btn-border);border-bottom-width:2px;border-radius:5px;background:var(--panel)}
.note{display:flex;align-items:flex-start;gap:6px;margin:0 0 8px 28px;color:var(--note);font:22px/1.1 "Bradley Hand","Segoe Print","Comic Sans MS",cursive}
.note-arrow{width:44px;height:30px;flex:none;transform:translateY(6px)}
:root{--note:#3b82f6}:root[data-theme=light]{--note:#1d4ed8}
.ex{position:relative;margin:8px 0}
.ex[data-point="icon"]{padding-left:300px}
.ex-pane pre{max-height:none}
.ex .look-label:empty{display:none}
.ex-note{position:absolute;left:0;top:0;margin:0;width:max-content;max-width:240px;font-size:24px;line-height:1.2;visibility:hidden;pointer-events:none}
.mark{}
.ex-arrow{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;color:var(--note)}

.cmds-more{margin-top:10px}.cmds-more summary{color:var(--muted);font-size:12px}.cmds-more summary a{color:var(--muted)}
.dur{float:right;margin-left:24px;font-weight:400;color:var(--faint)}
</style></head><body data-filter="interactive">
<nav><div class="nav-main"><button data-main="outputs" class="on">Outputs <span>${records.length}</span></button>${changesFile ? `<button data-main="features">New features <span>${changesFile.patterns.filter((p) => p.kind === "standard").length}</span></button>` : ""}</div>
<div class="nav-outputs"><input id="find" placeholder="Filter commands" autocomplete="off">
${nav}</div><div class="nav-features">${featureNav()}</div></nav>
<main>
<h1>Supabase CLI output gallery</h1>
<div class="bar">
<button data-f="interactive" class="on">Interactive (${count("interactive")})</button>
<button data-f="json">JSON (${jsonCount})</button>
<button data-f="help">--help (${count("help")})</button>
<button data-f="all">All (${records.length})</button>
<span class="count">${GALLERY_COLUMNS}-column terminal, current and next looks</span>
<button id="sets" title="Switch the next look's glyphs, colours, spinner and picker">Style: ours</button>
<button id="termstyle" title="Switch terminal style">Warp / Terminal</button>
<button id="theme" title="Switch light or dark">Light / dark</button>
</div>
${changesSummary()}
${sections}
</main>
<script>
document.body.dataset.term=localStorage.getItem('gallery-term')||'warp';
document.getElementById('termstyle').onclick=()=>{document.body.dataset.term=document.body.dataset.term==='warp'?'macos':'warp';localStorage.setItem('gallery-term',document.body.dataset.term);};
const setsButton=document.getElementById('sets');
const applySets=(sets)=>{document.body.dataset.sets=sets;setsButton.textContent=sets==='ours'?'Style: ours':'Style: Julian’s';localStorage.setItem('gallery-sets',sets);};
applySets(localStorage.getItem('gallery-sets')||'ours');
setsButton.onclick=()=>applySets(document.body.dataset.sets==='ours'?'alt':'ours');
const root=document.documentElement;
root.dataset.theme=localStorage.getItem('gallery-theme')||(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark');

document.getElementById('theme').onclick=()=>{root.dataset.theme=root.dataset.theme==='light'?'dark':'light';localStorage.setItem('gallery-theme',root.dataset.theme);};
const syncNav=()=>{const q=document.getElementById('find').value.toLowerCase();document.querySelectorAll('.nav-outputs a').forEach(a=>{const sec=document.getElementById(a.dataset.section);const shown=getComputedStyle(sec).display!=='none';a.hidden=!shown||!a.dataset.path.toLowerCase().includes(q);});document.querySelectorAll('nav a.off').forEach(a=>a.classList.remove('off'));
[...document.querySelectorAll('nav .branch')].reverse().forEach(d=>{const head=d.firstElementChild;const rest=[...d.children].slice(1).some(c=>c.matches('a:not([hidden])')||c.querySelector?.('a:not([hidden])'));
if(head.tagName==='A'&&head.hidden&&rest){head.hidden=false;head.classList.add('off');}
d.hidden=!rest&&(head.tagName!=='A'||head.hidden);});};
document.getElementById('find').oninput=syncNav;
// Scroll spy: the current section is the last visible one whose top has passed the sticky bar.
const links=new Map([...document.querySelectorAll('.nav-outputs a')].map(a=>[a.dataset.section,a]));
let current=null,queued=false;
const featureLinks=[...document.querySelectorAll('.nav-features a')];
const spy=()=>{queued=false;const line=document.querySelector('.bar').getBoundingClientRect().bottom+8;let here=null;
if(document.body.dataset.filter==='changes'){let at=featureLinks[0];for(const a of featureLinks){const t=document.getElementById(a.dataset.pattern);if(t&&t.getBoundingClientRect().top<=line)at=a;}featureLinks.forEach(a=>a.classList.toggle('here',a===at));return;}
for(const sec of document.querySelectorAll('main section')){if(sec.offsetParent===null)continue;if(sec.getBoundingClientRect().top<=line)here=sec;else break;}
const shown=[...document.querySelectorAll('main section')].filter(sec=>sec.offsetParent!==null);
if(innerHeight+scrollY>=document.documentElement.scrollHeight-2)here=shown.at(-1)??here;
here??=shown[0];
if(!here||here.id===current)return;current=here.id;
links.forEach((a,id)=>a.classList.toggle('here',id===current));
links.get(current)?.scrollIntoView({block:'nearest'});
if(location.hash!=='#'+current)history.replaceState(null,'','#'+current);};
addEventListener('scroll',()=>{if(!queued){queued=true;requestAnimationFrame(spy);}},{passive:true});
addEventListener('resize',spy);
let lastOutputs='interactive';
const setFilter=(f)=>{if(f!=='changes')lastOutputs=f;document.body.dataset.filter=f;document.querySelectorAll('.bar button[data-f]').forEach(x=>x.classList.toggle('on',x.dataset.f===f));document.querySelectorAll('.nav-main button').forEach(x=>x.classList.toggle('on',(x.dataset.main==='features')===(f==='changes')));syncNav();current=null;spy();};
document.querySelectorAll('.nav-main button').forEach(b=>b.onclick=()=>{setFilter(b.dataset.main==='features'?'changes':lastOutputs);scrollTo(0,0);});
document.querySelectorAll('.bar button[data-f]').forEach(b=>b.onclick=()=>setFilter(b.dataset.f));
// Chips open the pattern in the summary; summary links open the command's cards.
const jump=(f,e,a)=>{e.preventDefault();if(document.body.dataset.filter!==f&&!(f==='interactive'&&document.body.dataset.filter==='all'))setFilter(f);document.getElementById(a.getAttribute('href').slice(1))?.scrollIntoView();};
document.querySelectorAll('a[data-to-changes]').forEach(a=>a.onclick=(e)=>jump('changes',e,a));
document.querySelectorAll('.openall').forEach(b=>b.onclick=()=>{const all=[...b.closest('section').querySelectorAll('details.outcome')];const open=!all.every(d=>d.open);all.forEach(d=>d.open=open);b.textContent=open?'Close all':'Open all';});
document.querySelectorAll('a[data-to-interactive]').forEach(a=>a.onclick=(e)=>jump('interactive',e,a));
if(/^#(p-|by-command|s-changes)/.test(location.hash)){setFilter('changes');document.getElementById(location.hash.slice(1))?.scrollIntoView();}
syncNav();spy();
// Line each note up with the first changed line of its example.
// Put each note level with the text that changed, then draw its arrow to that text.
// Each note sits in the blank space right of the changed line, clear of every line beside it, with a short arrow to it.
const placeNotes=()=>document.querySelectorAll('.ex').forEach(ex=>{ex.querySelector('svg.ex-arrow')?.remove();
const m=ex.querySelector('.mark');const n=ex.querySelector('.ex-note');const pre=ex.querySelector('pre');if(!m||!n||!pre||ex.offsetParent===null)return;
const widths=JSON.parse(pre.dataset.widths||'[]');const cs=getComputedStyle(pre);const lh=parseFloat(cs.lineHeight);
const probe=document.createElement('span');probe.textContent='M'.repeat(20);pre.appendChild(probe);const cw=probe.getBoundingClientRect().width/20;probe.remove();
const box=ex.getBoundingClientRect();const pr=pre.getBoundingClientRect();
const left0=pr.left+parseFloat(cs.paddingLeft)-pre.scrollLeft,top0=pr.top+parseFloat(cs.paddingTop)-pre.scrollTop;
const mr=m.getBoundingClientRect();const row=Math.round((mr.top-top0)/lh);const icon=ex.dataset.point==='icon';const lineEnd=icon?left0:left0+(widths[row]??0)*cw;
const nh=n.offsetHeight,nw=n.offsetWidth;const mid=mr.top+mr.height/2;
if(icon){const nt=Math.max(0,mid-box.top-nh/2);n.style.left='0px';n.style.top=nt+'px';n.style.visibility='visible';
const nb=n.querySelector('span').getBoundingClientRect();const sx=nb.right-box.left+10,sy=nt+18,ex2=mr.left-box.left-6,ey2=mid-box.top;
const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','ex-arrow');
const cx1=sx+40,cy1=sy,cx2=ex2-40,cy2=ey2;const a=Math.atan2(ey2-cy2,ex2-cx2);const h=(dx)=>(ex2-11*Math.cos(a+dx))+' '+(ey2-11*Math.sin(a+dx));
svg.innerHTML='<path d="M'+sx+' '+sy+' C'+cx1+' '+cy1+', '+cx2+' '+cy2+', '+ex2+' '+ey2+'" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M'+h(0.55)+' L'+ex2+' '+ey2+' L'+h(-0.55)+'" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
ex.appendChild(svg);return;}
let best=null;for(let k=-6;k<=4;k++){const top=mid-nh/2+k*lh;
const r0=Math.max(0,Math.floor((top-top0)/lh)),r1=Math.floor((top+nh-1-top0)/lh);
let widest=widths[row]??0;for(let r=r0;r<=r1;r++)widest=Math.max(widest,widths[r]??0);
const x=left0+widest*cw+56;const outside=top<top0||top+nh>pr.bottom-4||x+nw>pr.right;const startRow=Math.floor((top+16-top0)/lh);let crosses=false;if(icon){crosses=(widths[row-1]??1)>0||startRow>row-1;}else{for(let r=Math.min(startRow,row)+1;r<Math.max(startRow,row);r++){if((widths[r]??0)>(widths[row]??0))crosses=true;}}const cost=(x-lineEnd)+Math.abs(k)*lh*1.5+(outside||crosses?5000:0);
if(!best||cost<best.cost)best={top,x,cost};}
if(best.cost>=5000&&!pre.dataset.grown){pre.dataset.grown='1';pre.style.paddingBottom=(nh+lh)+'px';return placeNotes();}
const top=best.top,x=best.x;n.style.left=(x-box.left)+'px';n.style.top=(top-box.top)+'px';n.style.visibility='visible';
const x1=x-box.left-8,y1=top-box.top+16;const x2=icon?mr.left+mr.width/2-box.left:lineEnd-box.left+10,y2=icon?mr.top-2-box.top:mr.top+mr.height/2-box.top;
const rowAbove=mr.top-lh*0.55-box.top;const c1x=icon?x1-40:x1-24,c1y=icon?rowAbove:y1+18,c2x=icon?x2+24:x2+30,c2y=icon?rowAbove:y2;
const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','ex-arrow');
const d='M'+x1+' '+y1+' C'+c1x+' '+c1y+', '+c2x+' '+c2y+', '+x2+' '+y2;
const a=Math.atan2(y2-c2y,x2-c2x);const h=(dx)=>(x2-11*Math.cos(a+dx))+' '+(y2-11*Math.sin(a+dx));
svg.innerHTML='<path d="'+d+'" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M'+h(0.55)+' L'+x2+' '+y2+' L'+h(-0.55)+'" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
ex.appendChild(svg);});
document.querySelectorAll('.bar button[data-f],.nav-main button,a[data-to-changes]').forEach(b=>b.addEventListener('click',()=>requestAnimationFrame(placeNotes)));
document.querySelectorAll('.ex pre').forEach(p=>p.addEventListener('scroll',placeNotes,{passive:true}));
addEventListener('resize',placeNotes);
// Terminal style, theme and late fonts change line metrics, so place the notes again after each.
['termstyle','theme','sets'].forEach(id=>document.getElementById(id)?.addEventListener('click',()=>{document.querySelectorAll('.ex pre[data-grown]').forEach(p=>{delete p.dataset.grown;p.style.paddingBottom='';});requestAnimationFrame(placeNotes);}));
document.fonts?.ready.then(placeNotes);placeNotes();
</script>
</body></html>`;

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html);
console.log(
  `wrote ${outFile}: ${records.length} records (${records.length - jsonCount} interactive, ${jsonCount} json)`,
);
