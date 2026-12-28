import {
  applyEdits as applyJsonEditsToText,
  findNodeAtLocation,
  modify,
  parseTree,
  type FormattingOptions,
} from "jsonc-parser";
import * as SmolToml from "smol-toml";
import type { ConfigFormat } from "./config-format.ts";
import { parseJsonc } from "./jsonc.ts";
import { SCHEMA_DIRECTIVE_LINE } from "./schema-version.ts";
import {
  advancePastNewline,
  charAt,
  scanTomlDocument,
  scanValue,
  skipInlineWhitespace,
  skipToEndOfLine,
  type TomlHeaderToken,
  type TomlKeyToken,
  type TomlScanResult,
  type TomlToken,
} from "./toml-scan.ts";

/**
 * Format-preserving surgical editor for `supabase/config.{toml,json,jsonc}`. Pure and synchronous:
 * callers own reading the current file text and writing the returned text back out atomically.
 * Every edited document is re-parsed and deep-compared against the original before being
 * returned; any mismatch refuses rather than shipping wrong bytes. An edit replaces an existing
 * value's span in place, appends to an existing TOML array that its new value extends, inserts a
 * new line/table, or removes the lines that declare a path. Nothing else is touched, so untouched
 * comments, spacing, and quoting survive byte-for-byte. JSON/JSONC documents are span-edited
 * through `jsonc-parser`'s `modify`, keeping comments and trailing commas. See ADR 0023 for the
 * design rationale and rejected alternatives.
 */

export type ConfigEditValue =
  | string
  | number
  | boolean
  | ReadonlyArray<string | number | boolean>
  | { readonly [key: string]: ConfigEditValue };

export interface ConfigEdit {
  readonly path: ReadonlyArray<string>;
  readonly value: ConfigEditValue;
  readonly remove?: never;
}

/** Removes the value at `path` with everything beneath it. Removals apply before set edits. */
export interface ConfigRemoval {
  readonly path: ReadonlyArray<string>;
  readonly remove: true;
  readonly value?: never;
}

export type ConfigEditRefusalReason =
  | "duplicate_table_header"
  | "array_of_tables_on_path"
  | "inline_table_on_path"
  | "env_reference_target"
  | "empty_removal_path"
  | "verification_mismatch"
  | "parse_error";

export interface ConfigEditRefusal {
  readonly reason: ConfigEditRefusalReason;
  readonly path: ReadonlyArray<string>;
  readonly detail: string;
}

export interface AppliedConfigEdit {
  readonly path: ReadonlyArray<string>;
  readonly action: "replaced" | "inserted" | "removed";
  readonly createdTables: ReadonlyArray<ReadonlyArray<string>>;
}

export type ConfigEditOutcome =
  | {
      readonly kind: "applied";
      readonly text: string;
      readonly applied: ReadonlyArray<AppliedConfigEdit>;
    }
  | { readonly kind: "refused"; readonly refusal: ConfigEditRefusal };

/**
 * The `[remotes.<label>]` placement exception: a newly created remote block always lands at
 * EOF, preceded by one blank line, with `project_id` written first.
 */
const REMOTES_TABLE_NAME = "remotes";
const REMOTE_PROJECT_ID_KEY = "project_id";

/** A `[remotes.<label>]` block root — the one table this module places by a hardcoded rule. */
function isRemotesLabelRoot(path: ReadonlyArray<string>): boolean {
  return path.length === 2 && path[0] === REMOTES_TABLE_NAME;
}

// Duplicated from `lib/env.ts` rather than imported so this module avoids pulling in this
// package's wider env-resolution graph.
const ENV_CAPTURE_REGEX = /^env\((.*)\)$/;

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof SmolToml.TomlDate)
  );
}

function isPlainObjectValue(
  value: ConfigEditValue,
): value is { readonly [key: string]: ConfigEditValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathKey(path: ReadonlyArray<string>): string {
  return JSON.stringify(path);
}

function pathsEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/** True when `prefix` is a prefix of `path` (inclusive of exact equality). */
function startsWithPath(path: ReadonlyArray<string>, prefix: ReadonlyArray<string>): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);
}

function commonPrefixLength(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) {
    length++;
  }
  return length;
}

function lastSegmentOf(path: ReadonlyArray<string>): string {
  const segment = path[path.length - 1];
  return segment ?? "";
}

function valueAtPath(root: unknown, path: ReadonlyArray<string>): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function isDeclaredAtPath(root: unknown, path: ReadonlyArray<string>): boolean {
  let current: unknown = root;
  for (const [index, segment] of path.entries()) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) {
      return false;
    }
    if (index < path.length - 1) {
      current = current[segment];
    }
  }
  return true;
}

function isEnvReferenceValue(value: unknown): boolean {
  return typeof value === "string" && ENV_CAPTURE_REGEX.test(value);
}

/** Structural equality that special-cases `SmolToml.TomlDate` (compared by its own
 * round-trip-faithful `toISOString()`, since two distinct instances of "the same" TOML
 * date/time are never `===`). Used both for mandatory re-parse verification and for
 * detecting a no-op edit. */
export function deepEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (a instanceof SmolToml.TomlDate || b instanceof SmolToml.TomlDate) {
    return (
      a instanceof SmolToml.TomlDate &&
      b instanceof SmolToml.TomlDate &&
      a.toISOString() === b.toISOString()
    );
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => deepEqualValue(value, b[index]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => Object.hasOwn(b, key) && deepEqualValue(a[key], b[key]))
    );
  }
  return false;
}

function deepSetOne(root: unknown, path: ReadonlyArray<string>, value: unknown): unknown {
  if (path.length === 0) {
    return value;
  }
  const head = path[0];
  if (head === undefined) {
    return value;
  }
  const rest = path.slice(1);
  const base = isPlainRecord(root) ? root : {};
  const existingChild = Object.hasOwn(base, head) ? base[head] : undefined;
  return { ...base, [head]: deepSetOne(existingChild, rest, value) };
}

/** Applies every edit's `path`/`value` on top of `root`, immutably, replacing the whole
 * destination subtree for an object-valued edit. This is the expected-value side of mandatory
 * verification for both formats. */
function deepSet(root: unknown, edits: ReadonlyArray<ConfigEdit>): unknown {
  return edits.reduce<unknown>(
    (accumulator, edit) => deepSetOne(accumulator, edit.path, edit.value),
    root,
  );
}

function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function refused(
  reason: ConfigEditRefusalReason,
  path: ReadonlyArray<string>,
  detail: string,
): ConfigEditOutcome {
  return { kind: "refused", refusal: { reason, path, detail } };
}

/** True when every edit's value already equals the destination's current (parsed) value —
 * nothing would change, so the caller returns the source untouched rather than reformatting
 * it (JSON) or re-deriving splices that would net out to identical bytes (TOML). */
function allEditsAreNoOps(root: unknown, edits: ReadonlyArray<ConfigEdit>): boolean {
  return edits.every((edit) => deepEqualValue(valueAtPath(root, edit.path), edit.value));
}

function unchangedOutcome(source: string, edits: ReadonlyArray<ConfigEdit>): ConfigEditOutcome {
  return {
    kind: "applied",
    text: source,
    applied: edits.map((edit) => ({ path: edit.path, action: "replaced", createdTables: [] })),
  };
}

type ConfigEditLeafValue = string | number | boolean | ReadonlyArray<string | number | boolean>;

interface LeafEdit {
  readonly originalIndex: number;
  readonly path: ReadonlyArray<string>;
  readonly value: ConfigEditLeafValue;
}

function flattenEdits(edits: ReadonlyArray<ConfigEdit>): ReadonlyArray<LeafEdit> {
  const leaves: Array<LeafEdit> = [];
  const walk = (
    originalIndex: number,
    path: ReadonlyArray<string>,
    value: ConfigEditValue,
  ): void => {
    if (isPlainObjectValue(value)) {
      for (const [key, child] of Object.entries(value)) {
        walk(originalIndex, [...path, key], child);
      }
      return;
    }
    leaves.push({ originalIndex, path, value });
  };
  edits.forEach((edit, index) => walk(index, edit.path, edit.value));
  return leaves;
}

const BARE_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

function renderBasicString(value: string): string {
  let escaped = "";
  for (const ch of value) {
    if (ch === "\\") {
      escaped += "\\\\";
    } else if (ch === '"') {
      escaped += '\\"';
    } else if (ch === "\n") {
      escaped += "\\n";
    } else if (ch === "\r") {
      escaped += "\\r";
    } else if (ch === "\t") {
      escaped += "\\t";
    } else {
      const code = ch.codePointAt(0) ?? 0;
      escaped += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
    }
  }
  return `"${escaped}"`;
}

function renderKeySegment(segment: string): string {
  return BARE_KEY_PATTERN.test(segment) ? segment : renderBasicString(segment);
}

function renderKeyPath(path: ReadonlyArray<string>): string {
  return path.map(renderKeySegment).join(".");
}

function renderScalar(value: string | number | boolean): string {
  if (typeof value === "string") {
    return renderBasicString(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return String(value);
}

// A plain `Array.isArray` guard doesn't exclude `ReadonlyArray<...>` from the non-array branch
// of `ConfigEditLeafValue` (readonly arrays aren't assignable to the built-in guard's `any[]`
// predicate type), so this needs its own explicit predicate to narrow both branches.
function isLeafArrayValue(
  value: ConfigEditLeafValue,
): value is ReadonlyArray<string | number | boolean> {
  return Array.isArray(value);
}

function renderLeafValue(value: ConfigEditLeafValue): string {
  return isLeafArrayValue(value) ? `[${value.map(renderScalar).join(", ")}]` : renderScalar(value);
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applySplices(source: string, splices: ReadonlyArray<Splice>): string {
  const ordered = [...splices].sort((a, b) => b.start - a.start || b.end - a.end);
  let result = source;
  for (const splice of ordered) {
    result = result.slice(0, splice.start) + splice.text + result.slice(splice.end);
  }
  return result;
}

function findDuplicateTableHeader(
  headers: ReadonlyArray<TomlHeaderToken>,
): ReadonlyArray<string> | undefined {
  const seen = new Set<string>();
  for (const header of headers) {
    if (header.isArrayOfTables) {
      continue;
    }
    const key = pathKey(header.path);
    if (seen.has(key)) {
      return header.path;
    }
    seen.add(key);
  }
  return undefined;
}

function findArrayOfTablesOnPath(
  headers: ReadonlyArray<TomlHeaderToken>,
  path: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined {
  for (let length = 1; length <= path.length; length++) {
    const prefix = path.slice(0, length);
    if (headers.some((header) => header.isArrayOfTables && pathsEqual(header.path, prefix))) {
      return prefix;
    }
  }
  return undefined;
}

function findInlineTableOnPath(
  keyTokens: ReadonlyArray<TomlKeyToken>,
  path: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined {
  for (const key of keyTokens) {
    if (key.insideInlineTable && key.path.length < path.length && startsWithPath(path, key.path)) {
      return key.path;
    }
  }
  return undefined;
}

function lastKvTokenForTableIndex(
  tokens: ReadonlyArray<TomlToken>,
  tableIndex: number,
): TomlKeyToken | undefined {
  let last: TomlKeyToken | undefined;
  for (const token of tokens) {
    if (token.kind === "kv" && token.tableIndex === tableIndex) {
      last = token;
    }
  }
  return last;
}

function lastKvEndForTableIndex(
  tokens: ReadonlyArray<TomlToken>,
  tableIndex: number,
): number | undefined {
  return lastKvTokenForTableIndex(tokens, tableIndex)?.end;
}

function headerEndAt(headers: ReadonlyArray<TomlHeaderToken>, index: number): number {
  const header = headers[index];
  return header === undefined ? 0 : header.end;
}

/** The line's own leading run of spaces/tabs, read straight off `source` rather than the
 * token's own fields (no token carries its indentation directly). Used to copy an inserted
 * key's indentation from the sibling line it's inserted after (see `planTomlSplices`'s
 * "insert into an existing table" branch) rather than always writing flush-left. */
function indentOfLineAt(source: string, lineStart: number): string {
  return source.slice(lineStart, skipInlineWhitespace(source, lineStart));
}

/**
 * Where a brand new table (one with no existing header at all) is inserted: right after
 * whichever existing table shares the longest path prefix with it (ties broken by file order —
 * the later one wins), or at EOF when no existing table shares any prefix at all.
 * `[remotes.<label>]` blocks bypass this entirely (see the caller) — they always go to EOF.
 */
function placementOffsetForNewTable(
  scan: TomlScanResult,
  targetPath: ReadonlyArray<string>,
): number {
  let bestIndex = -1;
  let bestLength = 0;
  scan.headers.forEach((header, index) => {
    if (header.isArrayOfTables) {
      return;
    }
    const length = commonPrefixLength(header.path, targetPath);
    if (length > 0 && length >= bestLength) {
      bestLength = length;
      bestIndex = index;
    }
  });
  if (bestIndex === -1) {
    return scan.source.length;
  }
  return lastKvEndForTableIndex(scan.tokens, bestIndex) ?? headerEndAt(scan.headers, bestIndex);
}

interface InsertPiece {
  readonly needsBlankLineBefore: boolean;
  readonly text: string;
}

function pushInsertPiece(
  map: Map<number, Array<InsertPiece>>,
  offset: number,
  piece: InsertPiece,
): void {
  const bucket = map.get(offset);
  if (bucket) {
    bucket.push(piece);
  } else {
    map.set(offset, [piece]);
  }
}

interface MissingTableEntry {
  readonly path: ReadonlyArray<string>;
  readonly leaves: Array<LeafEdit>;
}

/** Renders a cluster of newly created tables (shallow-to-deep order already applied by the
 * caller) as one contiguous block: a blank line between each header (matching this file
 * format's own convention — every table, including nested sub-tables, is blank-line
 * separated), `[remotes.<label>]`'s own direct keys sorted `project_id` first. */
function renderMissingTableCluster(
  entries: ReadonlyArray<MissingTableEntry>,
  newline: string,
): string {
  return entries
    .map((entry, index) => {
      const orderedLeaves = isRemotesLabelRoot(entry.path)
        ? [...entry.leaves].sort((a, b) => {
            const aRank = lastSegmentOf(a.path) === REMOTE_PROJECT_ID_KEY ? 0 : 1;
            const bRank = lastSegmentOf(b.path) === REMOTE_PROJECT_ID_KEY ? 0 : 1;
            return aRank - bRank;
          })
        : entry.leaves;
      const header = `[${renderKeyPath(entry.path)}]${newline}`;
      const body = orderedLeaves
        .map(
          (leaf) =>
            `${renderKeySegment(lastSegmentOf(leaf.path))} = ${renderLeafValue(leaf.value)}${newline}`,
        )
        .join("");
      return (index === 0 ? "" : newline) + header + body;
    })
    .join("");
}

interface TomlPlanResult {
  readonly splices: ReadonlyArray<Splice>;
  readonly createdTablesByLeaf: ReadonlyMap<LeafEdit, ReadonlyArray<ReadonlyArray<string>>>;
}

/**
 * Splices that append `additions` to the array spanning `[start, end)`, after its last item,
 * following its layout: inline arrays stay inline, multi-line arrays get one line per item with
 * the last item's indentation, and the trailing-comma style is kept. An empty multi-line array
 * gets its items above the closing bracket, so comments inside it stay. `undefined` when the span
 * cannot be read as an array, or is an empty inline one.
 */
function arrayAppendSplices(
  source: string,
  start: number,
  end: number,
  additions: ReadonlyArray<string | number | boolean>,
  newline: string,
): ReadonlyArray<Splice> | undefined {
  const close = end - 1;
  if (source[start] !== "[" || source[close] !== "]") {
    return undefined;
  }
  let cursor = start + 1;
  let lastEnd = -1;
  let lastIsComma = false;
  let lastComment = -1;
  while (cursor < close) {
    const ch = charAt(source, cursor);
    if (ch === "#") {
      lastComment = cursor;
      cursor = skipToEndOfLine(source, cursor);
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      cursor++;
      continue;
    }
    const next =
      ch === '"' || ch === "'" || ch === "[" || ch === "{" ? scanValue(source, cursor) : cursor + 1;
    if (next === null) {
      return undefined;
    }
    lastIsComma = ch === ",";
    lastEnd = next;
    cursor = next;
  }
  const items = additions.map(renderScalar);
  if (lastEnd === -1) {
    if (!source.slice(start, close).includes("\n")) {
      return undefined;
    }
    const closeLineStart = source.lastIndexOf("\n", close - 1) + 1;
    const commentLineStart = source.lastIndexOf("\n", lastComment - 1) + 1;
    const indent =
      lastComment !== -1 && commentLineStart > start
        ? indentOfLineAt(source, commentLineStart)
        : `${indentOfLineAt(source, closeLineStart)}  `;
    const lines = items
      .map((item, index) => `${indent}${item}${index < items.length - 1 ? "," : ""}${newline}`)
      .join("");
    return [{ start: closeLineStart, end: closeLineStart, text: lines }];
  }
  if (!source.slice(lastEnd, close).includes("\n")) {
    return [
      {
        start: lastEnd,
        end: lastEnd,
        text: lastIsComma ? ` ${items.join(", ")},` : `, ${items.join(", ")}`,
      },
    ];
  }
  const indent = indentOfLineAt(source, source.lastIndexOf("\n", lastEnd - 1) + 1);
  const lineEnd = advancePastNewline(source, skipToEndOfLine(source, lastEnd));
  const lines = items
    .map(
      (item, index) =>
        `${indent}${item}${lastIsComma || index < items.length - 1 ? "," : ""}${newline}`,
    )
    .join("");
  return [
    ...(lastIsComma ? [] : [{ start: lastEnd, end: lastEnd, text: "," }]),
    { start: lineEnd, end: lineEnd, text: lines },
  ];
}

/** The elements `next` adds after `current` when it extends it, else `undefined`. */
function appendedElements(
  current: unknown,
  next: ConfigEditLeafValue,
): ReadonlyArray<string | number | boolean> | undefined {
  if (!Array.isArray(current) || !isLeafArrayValue(next) || next.length <= current.length) {
    return undefined;
  }
  return current.every((value, index) => deepEqualValue(value, next[index]))
    ? next.slice(current.length)
    : undefined;
}

/**
 * Resolves every leaf edit's placement against the scanned document (see
 * {@link placementOffsetForNewTable} for the priority rule for brand-new tables) and returns the
 * full splice list plus which new tables each leaf caused to be created.
 */
function planTomlSplices(
  scan: TomlScanResult,
  leaves: ReadonlyArray<LeafEdit>,
  sourceValue: unknown,
): TomlPlanResult {
  const keyTokens = scan.tokens.filter((token): token is TomlKeyToken => token.kind === "kv");
  const replaceSplices: Array<Splice> = [];
  const insertPieces = new Map<number, Array<InsertPiece>>();
  const missingByPath = new Map<string, MissingTableEntry>();

  for (const leaf of leaves) {
    const exactKey = keyTokens.find((key) => pathsEqual(key.path, leaf.path));
    if (exactKey) {
      const additions = appendedElements(valueAtPath(sourceValue, leaf.path), leaf.value);
      const appendSplices =
        additions === undefined
          ? undefined
          : arrayAppendSplices(
              scan.source,
              exactKey.valueStart,
              exactKey.valueEnd,
              additions,
              scan.newline,
            );
      if (appendSplices !== undefined) {
        replaceSplices.push(...appendSplices);
        continue;
      }
      replaceSplices.push({
        start: exactKey.valueStart,
        end: exactKey.valueEnd,
        text: renderLeafValue(leaf.value),
      });
      continue;
    }

    const parent = leaf.path.slice(0, -1);
    const tableIndex = scan.headers.findIndex(
      (header) => !header.isArrayOfTables && pathsEqual(header.path, parent),
    );
    if (tableIndex !== -1) {
      const lastKvToken = lastKvTokenForTableIndex(scan.tokens, tableIndex);
      const offset = lastKvToken?.end ?? headerEndAt(scan.headers, tableIndex);
      // Copy the indentation of the sibling key line this insertion follows (the table's
      // last existing key — the new line goes right after it); an empty table has no such
      // sibling to copy, so it stays flush-left, matching prior behavior for that case.
      const indent =
        lastKvToken === undefined ? "" : indentOfLineAt(scan.source, lastKvToken.start);
      pushInsertPiece(insertPieces, offset, {
        needsBlankLineBefore: false,
        text: `${indent}${renderKeySegment(lastSegmentOf(leaf.path))} = ${renderLeafValue(leaf.value)}${scan.newline}`,
      });
      continue;
    }

    let dottedSiblingOffset: number | undefined;
    let dottedSiblingEnclosingLength = 0;
    for (const key of keyTokens) {
      if (key.path.length <= parent.length || !startsWithPath(key.path, parent)) {
        continue;
      }
      // A dotted-sibling candidate must be declared under an ancestor of `parent` (a table
      // header whose path is a prefix of `parent`, root included) via dotted-key assignment —
      // never a key living inside a genuine descendant table (e.g. `host` in
      // `[auth.email.smtp]` when inserting `auth.email.enable_confirmations`).
      const enclosingTablePath =
        key.tableIndex === -1 ? [] : (scan.headers[key.tableIndex]?.path ?? []);
      if (!startsWithPath(parent, enclosingTablePath)) {
        continue;
      }
      dottedSiblingOffset = key.end;
      dottedSiblingEnclosingLength = enclosingTablePath.length;
    }
    if (dottedSiblingOffset !== undefined) {
      const relative = leaf.path.slice(dottedSiblingEnclosingLength);
      pushInsertPiece(insertPieces, dottedSiblingOffset, {
        needsBlankLineBefore: false,
        text: `${renderKeyPath(relative)} = ${renderLeafValue(leaf.value)}${scan.newline}`,
      });
      continue;
    }

    const key = pathKey(parent);
    const bucket = missingByPath.get(key);
    if (bucket) {
      bucket.leaves.push(leaf);
    } else {
      missingByPath.set(key, { path: parent, leaves: [leaf] });
    }
  }

  const createdTablesByLeaf = new Map<LeafEdit, ReadonlyArray<ReadonlyArray<string>>>();

  function nearestMissingAncestor(path: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
    for (let length = path.length - 1; length >= 1; length--) {
      const candidate = path.slice(0, length);
      if (missingByPath.has(pathKey(candidate))) {
        return candidate;
      }
    }
    return undefined;
  }

  function clusterRootOf(path: ReadonlyArray<string>): ReadonlyArray<string> {
    let current = path;
    for (;;) {
      const ancestor = nearestMissingAncestor(current);
      if (ancestor === undefined) {
        return current;
      }
      current = ancestor;
    }
  }

  const clusters = new Map<string, Array<MissingTableEntry>>();
  for (const entry of missingByPath.values()) {
    const root = clusterRootOf(entry.path);
    const key = pathKey(root);
    const list = clusters.get(key);
    if (list) {
      list.push(entry);
    } else {
      clusters.set(key, [entry]);
    }
  }

  for (const entries of clusters.values()) {
    const ordered = [...entries].sort((a, b) => a.path.length - b.path.length);
    const rootEntry = ordered[0];
    if (rootEntry === undefined) {
      continue;
    }
    const rootPath = rootEntry.path;
    const offset = isRemotesLabelRoot(rootPath)
      ? scan.source.length
      : placementOffsetForNewTable(scan, rootPath);
    const text = renderMissingTableCluster(ordered, scan.newline);
    pushInsertPiece(insertPieces, offset, { needsBlankLineBefore: true, text });

    for (const entry of ordered) {
      const chain = ordered
        .filter((candidate) => startsWithPath(entry.path, candidate.path))
        .map((e) => e.path);
      for (const leaf of entry.leaves) {
        createdTablesByLeaf.set(leaf, chain);
      }
    }
  }

  const splices: Array<Splice> = [...replaceSplices];
  for (const [offset, pieces] of insertPieces) {
    let text = "";
    pieces.forEach((piece, index) => {
      if (index === 0 && offset === scan.source.length && !scan.endsWithNewline) {
        text += scan.newline;
      }
      if (piece.needsBlankLineBefore && (offset > 0 || index > 0)) {
        text += scan.newline;
      }
      text += piece.text;
    });
    splices.push({ start: offset, end: offset, text });
  }

  return { splices, createdTablesByLeaf };
}

function applyTomlEdits(source: string, edits: ReadonlyArray<ConfigEdit>): ConfigEditOutcome {
  const scan = scanTomlDocument(source);
  if ("error" in scan) {
    return refused("parse_error", [], `${scan.error} at offset ${scan.offset}`);
  }

  const duplicate = findDuplicateTableHeader(scan.headers);
  if (duplicate !== undefined) {
    return refused(
      "duplicate_table_header",
      duplicate,
      `[${renderKeyPath(duplicate)}] is declared more than once`,
    );
  }

  let sourceValue: unknown;
  try {
    sourceValue = SmolToml.parse(source);
  } catch (cause) {
    return refused("parse_error", [], describeError(cause));
  }

  if (allEditsAreNoOps(sourceValue, edits)) {
    return unchangedOutcome(source, edits);
  }

  const keyTokens = scan.tokens.filter((token): token is TomlKeyToken => token.kind === "kv");
  const leaves = flattenEdits(edits);

  for (const leaf of leaves) {
    const arrayOfTablesPath = findArrayOfTablesOnPath(scan.headers, leaf.path);
    if (arrayOfTablesPath !== undefined) {
      return refused(
        "array_of_tables_on_path",
        arrayOfTablesPath,
        `[[${renderKeyPath(arrayOfTablesPath)}]] is an array of tables; this editor cannot target a path through it`,
      );
    }
    const inlineTablePath = findInlineTableOnPath(keyTokens, leaf.path);
    if (inlineTablePath !== undefined) {
      return refused(
        "inline_table_on_path",
        inlineTablePath,
        `${renderKeyPath(inlineTablePath)} is an inline table; this editor cannot target a path through it`,
      );
    }
    const exactKey = keyTokens.find((key) => pathsEqual(key.path, leaf.path));
    if (exactKey !== undefined && isEnvReferenceValue(valueAtPath(sourceValue, leaf.path))) {
      return refused(
        "env_reference_target",
        leaf.path,
        `${renderKeyPath(leaf.path)} already holds an env() reference`,
      );
    }
    // A root-level single-segment path with no existing exact key has no table to insert a
    // dotted sibling into and no table header to append after — `planTomlSplices`'s "dotted
    // sibling" branch would otherwise treat every unrelated key in the document as a sibling
    // (an empty path is trivially a prefix of everything) and splice in a keyless ` = value`
    // line that only the mandatory re-parse would catch. Refuse up front instead.
    if (exactKey === undefined && leaf.path.length <= 1) {
      return refused(
        "verification_mismatch",
        leaf.path,
        `${renderKeyPath(leaf.path)} would insert a new root-level key; this editor only supports inserting into an existing or newly created table`,
      );
    }
  }

  const { splices, createdTablesByLeaf } = planTomlSplices(scan, leaves, sourceValue);
  const nextText = applySplices(source, splices);

  let reparsed: unknown;
  try {
    reparsed = SmolToml.parse(nextText);
  } catch {
    return refused("verification_mismatch", [], "edited document failed to re-parse");
  }
  const expected = deepSet(sourceValue, edits);
  if (!deepEqualValue(reparsed, expected)) {
    return refused(
      "verification_mismatch",
      [],
      "edited document does not match the expected structure",
    );
  }

  const applied = edits.map((edit, index) => {
    const action = isDeclaredAtPath(sourceValue, edit.path) ? "replaced" : "inserted";
    const createdTables = new Map<string, ReadonlyArray<string>>();
    for (const leaf of leaves) {
      if (leaf.originalIndex !== index) {
        continue;
      }
      for (const table of createdTablesByLeaf.get(leaf) ?? []) {
        createdTables.set(pathKey(table), table);
      }
    }
    return {
      path: edit.path,
      action,
      createdTables: [...createdTables.values()],
    } satisfies AppliedConfigEdit;
  });

  return { kind: "applied", text: nextText, applied };
}

function detectJsonNewline(source: string): "\n" | "\r\n" {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

function detectJsonFormatting(source: string): FormattingOptions {
  const match = /\n([ \t]+)\S/.exec(source);
  const indent = match?.[1] ?? "  ";
  const usesTabs = indent.includes("\t");
  return {
    insertSpaces: !usesTabs,
    tabSize: usesTabs ? 1 : indent.length,
    eol: detectJsonNewline(source),
  };
}

function lineEndAfterTrailer(
  text: string,
  from: number,
): { end: number; hadComma: boolean } | null {
  let pos = from;
  let hadComma = false;
  for (;;) {
    const ch = text[pos];
    if (ch === " " || ch === "\t") {
      pos++;
    } else if (ch === "," && !hadComma) {
      hadComma = true;
      pos++;
    } else if (ch === "/" && text[pos + 1] === "*") {
      const close = text.indexOf("*/", pos + 2);
      if (close === -1 || /[\r\n]/.test(text.slice(pos, close))) {
        return null;
      }
      pos = close + 2;
    } else if (ch === "/" && text[pos + 1] === "/") {
      while (pos < text.length && text[pos] !== "\r" && text[pos] !== "\n") {
        pos++;
      }
    } else if (ch === undefined || ch === "\r" || ch === "\n") {
      return { end: pos, hadComma };
    } else {
      return null;
    }
  }
}

/** `modify` inserts right after the previous value and reformats that line, which moves a
 * same-line trailing comment onto the new key; this appends after the line instead. */
function insertAfterLastProperty(
  text: string,
  leaf: { readonly path: ReadonlyArray<string>; readonly value: unknown },
  formatting: FormattingOptions,
): string | undefined {
  const root = parseTree(text, undefined, { allowTrailingComma: true });
  if (root === undefined) {
    return undefined;
  }
  let depth = leaf.path.length;
  let parent = findNodeAtLocation(root, [...leaf.path]);
  while (parent === undefined && depth > 0) {
    depth--;
    parent = findNodeAtLocation(root, leaf.path.slice(0, depth));
  }
  const prev = parent?.children?.[parent.children.length - 1];
  if (parent?.type !== "object" || depth === leaf.path.length || prev === undefined) {
    return undefined;
  }
  const prevEnd = prev.offset + prev.length;
  const trailer = lineEndAfterTrailer(text, prevEnd);
  if (trailer === null) {
    return undefined;
  }
  const eol = formatting.eol ?? "\n";
  const lineStart = Math.max(text.lastIndexOf("\n", prev.offset), -1) + 1;
  const baseIndent = /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? "";
  const [key, ...rest] = leaf.path.slice(depth);
  const nested = rest.reduceRight<unknown>((value, segment) => ({ [segment]: value }), leaf.value);
  const indentUnit = formatting.insertSpaces ? " ".repeat(formatting.tabSize ?? 2) : "\t";
  const rendered = JSON.stringify(nested, null, indentUnit).split("\n").join(`${eol}${baseIndent}`);
  const insertion = `${eol}${baseIndent}${JSON.stringify(key)}: ${rendered}${trailer.hadComma ? "," : ""}`;
  return (
    text.slice(0, prevEnd) +
    (trailer.hadComma ? "" : ",") +
    text.slice(prevEnd, trailer.end) +
    insertion +
    text.slice(trailer.end)
  );
}

/** Edits `source` towards `target` with minimal span edits so comments survive; undefined when
 * the result cannot be verified. */
export function updateJsonDocument(source: string, target: unknown): string | undefined {
  try {
    const current = parseJsonc(source);
    if (!isPlainRecord(current) || !isPlainRecord(target)) {
      return undefined;
    }
    const formattingOptions = detectJsonFormatting(source);
    let text = source;
    const sync = (
      path: ReadonlyArray<string>,
      from: Readonly<Record<string, unknown>>,
      to: Readonly<Record<string, unknown>>,
    ): void => {
      for (const key of Object.keys(from)) {
        if (!Object.hasOwn(to, key)) {
          text =
            removeProperty(text, [...path, key], false) ??
            applyJsonEditsToText(
              text,
              modify(text, [...path, key], undefined, { formattingOptions }),
            );
        }
      }
      for (const [key, value] of Object.entries(to)) {
        const keyPath = [...path, key];
        const existing = Object.hasOwn(from, key) ? from[key] : undefined;
        if (!Object.hasOwn(from, key)) {
          text =
            insertAfterLastProperty(text, { path: keyPath, value }, formattingOptions) ??
            applyJsonEditsToText(text, modify(text, keyPath, value, { formattingOptions }));
        } else if (isPlainRecord(existing) && isPlainRecord(value)) {
          sync(keyPath, existing, value);
        } else if (!deepEqualValue(existing, value)) {
          text = applyJsonEditsToText(text, modify(text, keyPath, value, { formattingOptions }));
        }
      }
    };
    sync([], current, target);
    return deepEqualValue(parseJsonc(text), target) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** `modify` removes from the end of the previous value, which moves a trailing comment onto the
 * wrong key; this removes the property's own line and keeps the previous key's separator strict. */
function removeProperty(
  text: string,
  path: ReadonlyArray<string>,
  heading: boolean,
): string | undefined {
  const root = parseTree(text, undefined, { allowTrailingComma: true });
  const property = root === undefined ? undefined : findNodeAtLocation(root, [...path])?.parent;
  const object = property?.parent;
  if (property?.type !== "property" || object?.type !== "object" || object.children === undefined) {
    return undefined;
  }
  let lineStart = text.lastIndexOf("\n", property.offset - 1) + 1;
  if (!/^[ \t]*$/.test(text.slice(lineStart, property.offset))) {
    return undefined;
  }
  // An explicit removal also takes the comment lines directly above the property as its heading,
  // unless they touch a line that stays: only a blank line, the start of the file or the line
  // that opens the object mark the block as the property's own. A save leaves comments alone.
  if (heading) {
    let top = lineStart;
    while (top > 0) {
      const above = text.lastIndexOf("\n", top - 2) + 1;
      if (!/^[ \t]*(\/\/.*|\/\*.*\*\/)\r?$/.test(text.slice(above, top - 1))) {
        break;
      }
      top = above;
    }
    const aboveStart = top === 0 ? 0 : text.lastIndexOf("\n", top - 2) + 1;
    const aboveBlock = text.slice(aboveStart, Math.max(top - 1, 0)).replace(/\r$/, "");
    const opensObject =
      object.children[0] === property && object.offset >= aboveStart && object.offset < top;
    if (top === 0 || /^\s*$/.test(aboveBlock) || opensObject) {
      lineStart = top;
    }
  }
  const trailer = lineEndAfterTrailer(text, property.offset + property.length);
  if (trailer === null) {
    return undefined;
  }
  // The only property: leave an empty `{}` rather than a stray line break.
  const open = object.offset + 1;
  const close = object.offset + object.length - 1;
  if (
    heading &&
    object.children.length === 1 &&
    /^[\s,]*$/.test(text.slice(open, lineStart) + text.slice(trailer.end, close))
  ) {
    return text.slice(0, open) + text.slice(close);
  }
  const eolLength = text.startsWith("\r\n", trailer.end) ? 2 : text[trailer.end] === "\n" ? 1 : 0;
  const removed = text.slice(0, lineStart) + text.slice(trailer.end + eolLength);
  const prev = object.children[object.children.length - 2];
  if (
    object.children[object.children.length - 1] !== property ||
    trailer.hadComma ||
    prev === undefined
  ) {
    return removed;
  }
  let commaPos = prev.offset + prev.length;
  while (text[commaPos] === " " || text[commaPos] === "\t") {
    commaPos++;
  }
  return text[commaPos] === ","
    ? removed.slice(0, commaPos) + removed.slice(commaPos + 1)
    : undefined;
}

/** `removeProperty` only handles a property alone on its line. For one that shares its line,
 * `modify` deletes everything up to the next property, comments included, and reformats the whole
 * object; this removes just the property and its own comma. */
function removeSharedLineProperty(text: string, path: ReadonlyArray<string>): string | undefined {
  const root = parseTree(text, undefined, { allowTrailingComma: true });
  const property = root === undefined ? undefined : findNodeAtLocation(root, [...path])?.parent;
  const object = property?.parent;
  if (property?.type !== "property" || object?.type !== "object" || object.children === undefined) {
    return undefined;
  }
  const end = property.offset + property.length;
  const before = text.slice(0, property.offset);
  const after = text.slice(end);
  // The only property, with nothing but blanks and commas around it: leave an empty `{}`.
  const open = object.offset + 1;
  const close = object.offset + object.length - 1;
  const rest = text.slice(open, property.offset) + text.slice(end, close);
  if (object.children.length === 1 && /^[\s,]*$/.test(rest)) {
    return text.slice(0, open) + text.slice(close);
  }
  // Its own comma goes with it, plus the blanks after that comma.
  if (/^\s*,/.test(after)) {
    return before + after.replace(/^\s*,[ \t]*/, "");
  }
  // The last property, with no comma of its own: the comma before it goes instead.
  const index = object.children.indexOf(property);
  if (object.children[index + 1] !== undefined) {
    return undefined;
  }
  const prev = object.children[index - 1];
  if (prev === undefined) {
    return before.replace(/[ \t]+$/, "") + after;
  }
  const prevEnd = prev.offset + prev.length;
  const gap = text.slice(prevEnd, property.offset);
  return /^\s*,/.test(gap)
    ? text.slice(0, prevEnd) + gap.replace(/^\s*,/, "").trimEnd() + after
    : undefined;
}

function applyJsonEdits(source: string, edits: ReadonlyArray<ConfigEdit>): ConfigEditOutcome {
  let parsed: unknown;
  try {
    parsed = parseJsonc(source);
  } catch (cause) {
    return refused("parse_error", [], describeError(cause));
  }

  if (allEditsAreNoOps(parsed, edits)) {
    return unchangedOutcome(source, edits);
  }

  // Flattened to one leaf edit per scalar/array field so an object-valued edit only ever merges
  // the leaves it mentions, never deletes an unmentioned sibling. The env-reference check runs
  // per leaf for the same reason: an object edit's own top-level path is never itself a string.
  const leaves = flattenEdits(edits);

  for (const leaf of leaves) {
    if (isEnvReferenceValue(valueAtPath(parsed, leaf.path))) {
      return refused(
        "env_reference_target",
        leaf.path,
        `${leaf.path.join(".")} already holds an env() reference`,
      );
    }
  }

  const formattingOptions = detectJsonFormatting(source);
  let nextText = source;
  for (const leaf of leaves) {
    try {
      // An extended array gets only its new elements inserted, so comments on the existing ones survive.
      const current = valueAtPath(parsed, leaf.path);
      const additions = appendedElements(current, leaf.value);
      if (additions !== undefined && Array.isArray(current)) {
        for (const [offset, element] of additions.entries()) {
          nextText = applyJsonEditsToText(
            nextText,
            modify(nextText, [...leaf.path, current.length + offset], element, {
              formattingOptions,
              isArrayInsertion: true,
            }),
          );
        }
        continue;
      }
      nextText =
        insertAfterLastProperty(nextText, leaf, formattingOptions) ??
        applyJsonEditsToText(
          nextText,
          modify(nextText, [...leaf.path], leaf.value, { formattingOptions }),
        );
    } catch (cause) {
      return refused("verification_mismatch", leaf.path, describeError(cause));
    }
  }

  let reparsed: unknown;
  try {
    reparsed = parseJsonc(nextText);
  } catch {
    return refused("verification_mismatch", [], "edited document failed to re-parse");
  }
  // Verified against `deepSet` (the original, un-flattened `edits`) so a sibling an object-valued
  // edit would silently drop surfaces as a mismatch.
  const expected = deepSet(parsed, edits);
  if (!deepEqualValue(reparsed, expected)) {
    return refused(
      "verification_mismatch",
      [],
      "edited document does not match the expected structure",
    );
  }

  const applied = edits.map((edit): AppliedConfigEdit => ({
    path: edit.path,
    action: isDeclaredAtPath(parsed, edit.path) ? "replaced" : "inserted",
    createdTables: [],
  }));

  return { kind: "applied", text: nextText, applied };
}

function isRemoval(edit: ConfigEdit | ConfigRemoval): edit is ConfigRemoval {
  return "remove" in edit && edit.remove === true;
}

function deepRemoveOne(root: unknown, path: ReadonlyArray<string>): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isPlainRecord(root) || !Object.hasOwn(root, head)) {
    return root;
  }
  if (rest.length === 0) {
    const { [head]: _removed, ...kept } = root;
    return kept;
  }
  return { ...root, [head]: deepRemoveOne(root[head], rest) };
}

/** Drops each removed path's ancestors that the removal left empty. A TOML table exists only
 * while something declares it, so removing its last entry removes it too; JSON keeps the empty
 * object. Both sides of a removal's verification go through this so either outcome matches. */
function pruneEmptyAncestors(root: unknown, paths: ReadonlyArray<ReadonlyArray<string>>): unknown {
  let current = root;
  for (const path of paths) {
    for (let length = path.length - 1; length >= 1; length--) {
      const ancestor = path.slice(0, length);
      const value = valueAtPath(current, ancestor);
      // A missing ancestor, such as the implicit table of a removed dotted key, says nothing about
      // the ones above it.
      if (value === undefined) {
        continue;
      }
      if (!isPlainRecord(value) || Object.keys(value).length > 0) {
        break;
      }
      current = deepRemoveOne(current, ancestor);
    }
  }
  return current;
}

/** The requested paths minus any already covered by another requested path above it. */
function outermostPaths(
  paths: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<string>> {
  return paths.filter(
    (path, index) =>
      !paths.some(
        (other, otherIndex) =>
          startsWithPath(path, other) &&
          (other.length < path.length || (other.length === path.length && otherIndex < index)),
      ),
  );
}

function removedOutcome(text: string, paths: ReadonlyArray<ReadonlyArray<string>>) {
  return {
    kind: "applied",
    text,
    applied: paths.map((path) => ({ path, action: "removed", createdTables: [] })),
  } satisfies ConfigEditOutcome;
}

function verifyRemoval(
  parsedBefore: unknown,
  reparsed: unknown,
  paths: ReadonlyArray<ReadonlyArray<string>>,
): boolean {
  const expected = paths.reduce<unknown>(deepRemoveOne, parsedBefore);
  return deepEqualValue(pruneEmptyAncestors(reparsed, paths), pruneEmptyAncestors(expected, paths));
}

/**
 * Removes each path's table, its subtables wherever they're declared, and any key under the path
 * written as a dotted key or inline table. Blank lines decide which comments belong to a removed
 * table: those directly above its header or directly after its last key go with it, and a block set
 * apart by a blank line describes what follows, or stands alone at the end of the file, and stays.
 */
function removeTomlPaths(
  source: string,
  paths: ReadonlyArray<ReadonlyArray<string>>,
): ConfigEditOutcome {
  const scan = scanTomlDocument(source);
  if ("error" in scan) {
    return refused("parse_error", [], `${scan.error} at offset ${scan.offset}`);
  }
  const duplicate = findDuplicateTableHeader(scan.headers);
  if (duplicate !== undefined) {
    return refused(
      "duplicate_table_header",
      duplicate,
      `[${renderKeyPath(duplicate)}] is declared more than once`,
    );
  }
  let parsed: unknown;
  try {
    parsed = SmolToml.parse(source);
  } catch (cause) {
    return refused("parse_error", [], describeError(cause));
  }

  // Checked before deciding what is declared: a path through an array of tables never resolves,
  // so it would otherwise pass as already absent.
  for (const path of paths) {
    const arrayOfTables =
      findArrayOfTablesOnPath(scan.headers, path) ??
      scan.headers.find((header) => header.isArrayOfTables && startsWithPath(header.path, path))
        ?.path;
    if (arrayOfTables !== undefined) {
      return refused(
        "array_of_tables_on_path",
        arrayOfTables,
        `[[${renderKeyPath(arrayOfTables)}]] is an array of tables; this editor cannot remove through it`,
      );
    }
  }
  const live = outermostPaths(paths).filter(
    (path) => path.length > 0 && isDeclaredAtPath(parsed, path),
  );
  if (live.length === 0) {
    return removedOutcome(source, paths);
  }
  const keyTokens = scan.tokens.filter((token): token is TomlKeyToken => token.kind === "kv");
  for (const path of live) {
    const inlineTable = findInlineTableOnPath(keyTokens, path);
    if (inlineTable !== undefined) {
      return refused(
        "inline_table_on_path",
        inlineTable,
        `${renderKeyPath(inlineTable)} is an inline table; this editor cannot remove inside it`,
      );
    }
  }
  const underRemoved = (path: ReadonlyArray<string>) =>
    live.some((removed) => startsWithPath(path, removed));

  const { tokens } = scan;
  const doomed = new Set<number>();
  tokens.forEach((token, index) => {
    if (token.kind === "kv" && underRemoved(token.path)) {
      doomed.add(index);
    }
    if (token.kind !== "header" || !underRemoved(token.path)) {
      return;
    }
    // The table's heading: comments directly above its header, unless they also touch content
    // that stays, in which case they belong to that content.
    let above = index - 1;
    while (above >= 0 && tokens[above]?.kind === "comment") {
      above--;
    }
    if (above < 0 || tokens[above]?.kind === "blank" || doomed.has(above)) {
      for (let at = above + 1; at < index; at++) {
        const token = tokens[at];
        const line = token === undefined ? "" : source.slice(token.start, token.end);
        // The `#:schema` directive only counts in the file's preamble: anywhere else, keeping it
        // would move it to the top and make it the declaration.
        if (above >= 0 || !SCHEMA_DIRECTIVE_LINE.test(line)) {
          doomed.add(at);
        }
      }
    }
    // The header, its keys, and the comments directly after its last key.
    let end = index + 1;
    let ownEnd = index + 1;
    while (end < tokens.length && tokens[end]?.kind !== "header") {
      const kind = tokens[end]?.kind;
      if (kind === "kv" || (kind === "comment" && ownEnd === end)) {
        ownEnd = end + 1;
      }
      end++;
    }
    // Comments touching the header of a table that stays belong to that header, not to this one.
    const next = tokens[end];
    if (ownEnd === end && next?.kind === "header" && !underRemoved(next.path)) {
      while (ownEnd > index + 1 && tokens[ownEnd - 1]?.kind === "comment") {
        ownEnd--;
      }
    }
    for (let at = index; at < ownEnd; at++) {
      doomed.add(at);
    }
  });

  // Where a removal joined two runs of blank lines, keep one, and drop blank lines it left at
  // either end of the file.
  let previous: TomlToken["kind"] | undefined;
  let skipped = false;
  tokens.forEach((token, index) => {
    if (doomed.has(index)) {
      skipped = true;
      return;
    }
    if (token.kind === "blank" && skipped && (previous === undefined || previous === "blank")) {
      doomed.add(index);
      return;
    }
    previous = token.kind;
    skipped = false;
  });
  let removedAtEnd = false;
  for (let at = tokens.length - 1; at >= 0; at--) {
    if (doomed.has(at)) {
      removedAtEnd = true;
    } else if (removedAtEnd && tokens[at]?.kind === "blank") {
      doomed.add(at);
    } else {
      break;
    }
  }

  const nextText = applySplices(
    source,
    [...doomed].map((index) => {
      const token = tokens[index];
      return { start: token?.start ?? 0, end: token?.end ?? 0, text: "" };
    }),
  );
  let reparsed: unknown;
  try {
    reparsed = SmolToml.parse(nextText);
  } catch {
    return refused("verification_mismatch", [], "edited document failed to re-parse");
  }
  if (!verifyRemoval(parsed, reparsed, live)) {
    return refused(
      "verification_mismatch",
      [],
      "edited document does not match the expected structure",
    );
  }
  return removedOutcome(nextText, paths);
}

function removeJsonPaths(
  source: string,
  paths: ReadonlyArray<ReadonlyArray<string>>,
): ConfigEditOutcome {
  let parsed: unknown;
  try {
    parsed = parseJsonc(source);
  } catch (cause) {
    return refused("parse_error", [], describeError(cause));
  }
  // Document order, so that what a removal leaves behind for the next one to look at does not
  // depend on the order the caller listed them in.
  const root = parseTree(source, undefined, { allowTrailingComma: true });
  const offsetOf = (path: ReadonlyArray<string>): number =>
    root === undefined ? 0 : (findNodeAtLocation(root, [...path])?.parent?.offset ?? 0);
  const live = outermostPaths(paths)
    .filter((path) => path.length > 0 && isDeclaredAtPath(parsed, path))
    .sort((left, right) => offsetOf(left) - offsetOf(right));
  if (live.length === 0) {
    return removedOutcome(source, paths);
  }
  const formattingOptions = detectJsonFormatting(source);
  let nextText = source;
  for (const path of live) {
    try {
      nextText =
        removeProperty(nextText, path, true) ??
        removeSharedLineProperty(nextText, path) ??
        applyJsonEditsToText(
          nextText,
          modify(nextText, [...path], undefined, { formattingOptions }),
        );
    } catch (cause) {
      return refused("verification_mismatch", path, describeError(cause));
    }
  }
  let reparsed: unknown;
  try {
    reparsed = parseJsonc(nextText);
  } catch {
    return refused("verification_mismatch", [], "edited document failed to re-parse");
  }
  if (!verifyRemoval(parsed, reparsed, live)) {
    return refused(
      "verification_mismatch",
      [],
      "edited document does not match the expected structure",
    );
  }
  return removedOutcome(nextText, paths);
}

export function applyConfigEdits(
  source: string,
  format: ConfigFormat,
  edits: ReadonlyArray<ConfigEdit | ConfigRemoval>,
): ConfigEditOutcome {
  const sets = edits.filter((edit): edit is ConfigEdit => !isRemoval(edit));
  const removals = edits.filter(isRemoval).map((edit) => edit.path);
  if (removals.some((path) => path.length === 0)) {
    return refused("empty_removal_path", [], "a removal needs a non-empty path");
  }

  const applySets = (text: string) =>
    format === "json" ? applyJsonEdits(text, sets) : applyTomlEdits(text, sets);
  if (removals.length === 0) {
    return applySets(source);
  }
  const removed =
    format === "json" ? removeJsonPaths(source, removals) : removeTomlPaths(source, removals);
  if (removed.kind === "refused" || sets.length === 0) {
    return removed;
  }
  const setOutcome = applySets(removed.text);
  if (setOutcome.kind === "refused") {
    return setOutcome;
  }
  const appliedRemovals = [...removed.applied];
  const appliedSets = [...setOutcome.applied];
  return {
    kind: "applied",
    text: setOutcome.text,
    applied: edits.map((edit) =>
      isRemoval(edit)
        ? (appliedRemovals.shift() as AppliedConfigEdit)
        : (appliedSets.shift() as AppliedConfigEdit),
    ),
  };
}
