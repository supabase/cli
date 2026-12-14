/**
 * Appends or removes one `[section]` in a TOML file textually rather than through a
 * parse-and-rewrite round trip, since `saveProjectConfig` would discard the user's comments and
 * formatting. Neither handles multiline strings or every way a key can be written, so callers
 * ask the decoded config whether an entry exists, and re-parse what they are about to write.
 */

/** A TOML bare key needs no quoting; anything else does. */
function isBareKey(key: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(key);
}

/** The escapes TOML names, for the control characters that have one. */
const TOML_NAMED_ESCAPES: Record<string, string> = {
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

/**
 * Escapes a string for a TOML basic (double-quoted) string. Control characters need the same
 * treatment as quotes and backslashes: TOML forbids them raw, and a path may legally contain
 * one (an embedded newline in a directory name) — writing it through verbatim would leave
 * `config.toml` unparseable after the scaffold is already on disk.
 */
function quote(value: string): string {
  let escaped = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") {
      escaped += "\\\\";
    } else if (char === '"') {
      escaped += '\\"';
    } else if (code < 0x20 || code === 0x7f) {
      escaped += TOML_NAMED_ESCAPES[char] ?? `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      escaped += char;
    }
  }
  return `"${escaped}"`;
}

/**
 * Whether `value` is a whole, non-negative, finite number `[compute.<name>] instances` can
 * render without lying: `1.5`/`-1`/`1e21` are valid TOML the schema rejects, while
 * `String(NaN)`/`String(Infinity)` render tokens TOML has no reading for at all. Only the
 * second kind fails a re-parse, so the first kind must be stopped here.
 */
export function isRenderableTomlNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Render `key` for use in a table header or key position. */
export function tomlKey(key: string): string {
  return isBareKey(key) ? key : quote(key);
}

/** A value a `[compute.<name>]` key can be written as. */
export type TomlSectionValue = string | number | boolean | ReadonlyArray<string>;

/**
 * `key = "value"`, `key = value` for a number or boolean, or `key = ["a", "b"]` for a list — quoting a
 * count would write a TOML string, and the schema types `[compute.<name>] instances` as a
 * number, so a quoted count would stop `config.toml` from loading at all. Rendering doesn't
 * validate: {@link isRenderableTomlNumber} is the guard that keeps `1.5`/`-1` from reaching
 * here, since `planComputeEntry`'s re-parse is a syntax check, not a schema one.
 *
 * A list renders on one line, however long: the appended table is read back and re-parsed
 * before it is written, and a single-line array is the form that check is known to survive.
 */
function renderPair(key: string, value: TomlSectionValue): string {
  const rendered =
    typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : typeof value === "string"
        ? quote(value)
        : `[${value.map((entry) => quote(entry)).join(", ")}]`;
  return `${tomlKey(key)} = ${rendered}`;
}

/**
 * `text` with a `[header]` table holding `values` appended to the end. Cannot fail: the
 * caller has already established that no such table exists. An empty (or whitespace-only)
 * file gets no leading blank line; an existing one gets exactly one, however it was
 * terminated.
 */
export function appendTomlSection(
  text: string,
  header: string,
  values: Readonly<Record<string, TomlSectionValue>>,
): string {
  const block = [
    `[${header}]`,
    ...Object.entries(values).map(([key, value]) => renderPair(key, value)),
  ].join("\n");

  if (text.trim() === "") {
    return `${block}\n`;
  }
  return `${text.replace(/\n*$/, "")}\n\n${block}\n`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * `text` without the `[table.<key>]` table and its `[table.<key>.*]` subtables, each removed up to
 * the next table header. Comments and blank lines directly above that next header stay, since they
 * describe it. A key written any other way (a dotted key or an inline table under `[table]`) is
 * left in place: the caller re-parses the result to find out whether the removal took.
 */
export function removeTomlTable(text: string, table: string, key: string): string {
  const keyPattern = isBareKey(key)
    ? `(?:${escapeRegExp(key)}|"${escapeRegExp(key)}"|'${escapeRegExp(key)}')`
    : `(?:"${escapeRegExp(key)}"|'${escapeRegExp(key)}')`;
  const target = new RegExp(
    `^\\s*\\[\\s*${escapeRegExp(table)}\\s*\\.\\s*${keyPattern}\\s*[.\\]]`,
    "u",
  );
  const header = /^\s*\[/u;
  const trivia = /^\s*(?:#.*)?$/u;

  const kept: Array<string> = [];
  // Lines of a removed table held back while they could still be the next header's comments.
  let held: Array<string> = [];
  let removing = false;
  // The delimiter of a multiline string the scan is inside, whose lines are never headers.
  let openString: string | undefined;
  for (const line of text.split("\n")) {
    const isHeader = openString === undefined && header.test(line);
    openString = multilineStringStateAfter(line, openString);
    if (isHeader) {
      const comments = held.findIndex((line) => line.trim().startsWith("#"));
      if (removing && comments !== -1) {
        kept.push(...held.slice(comments));
      }
      held = [];
      removing = target.test(line);
    }
    if (!removing) {
      kept.push(line);
    } else if (trivia.test(line) && !isHeader) {
      held.push(line);
    } else {
      held = [];
    }
  }
  return kept.join("\n");
}

/**
 * Whether a TOML multiline string (`"""` or `'''`) is still open after `line`, given the one open
 * before it. Single-line strings and comments are skipped so their quotes don't count.
 */
function multilineStringStateAfter(line: string, open: string | undefined): string | undefined {
  let index = 0;
  let current = open;
  while (index < line.length) {
    if (current !== undefined) {
      const close = line.indexOf(current, index);
      if (close === -1) {
        return current;
      }
      if (current === '"""' && isEscaped(line, close)) {
        index = close + 1;
        continue;
      }
      index = close + 3;
      current = undefined;
      continue;
    }
    const char = line[index];
    if (char === "#") {
      return undefined;
    }
    if (line.startsWith('"""', index) || line.startsWith("'''", index)) {
      current = line.slice(index, index + 3);
      index += 3;
      continue;
    }
    if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < line.length && (line[end] !== char || (char === '"' && isEscaped(line, end)))) {
        end++;
      }
      index = end + 1;
      continue;
    }
    index++;
  }
  return current;
}

/** Whether the character at `index` is preceded by an odd number of backslashes. */
function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}
