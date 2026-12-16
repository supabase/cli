import { DateTime } from "effect";

import { formatAge } from "../../command-internal/age.format.ts";
import { formatStatus } from "../../output/status.ts";
import { escapeControlCharacters } from "../../shared/output/escape-control-characters.ts";
import type { Block } from "../../ui/output.ts";
import { muted, plainOf, rich, strong } from "../../ui/text.ts";
import type { Rich } from "../../ui/text.ts";

const GUTTER = 2;
const STEP = 2;
const LABEL_WIDTH = 16;
const SAMPLE_SERIES_KEY = "points";
const SAMPLE_PREVIEW_LIMIT = 10;
const LONG_TEXT_LENGTH = 40;
const SIGNIFICANT_DIGITS = 6;
const UNIX_SECONDS_MIN = 1_000_000_000;
const UNIX_SECONDS_MAX = 10_000_000_000;
const ACRONYMS: ReadonlySet<string> = new Set([
  "id",
  "url",
  "fdw",
  "dns",
  "api",
  "sql",
  "tls",
  "wal",
]);
const STATE_KEY = /(^|_)(status|state|readiness|connectivity|availability|observation)$/;
const CODE = /^[a-z][a-z0-9_]*$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

type JsonObject = Readonly<Record<string, unknown>>;
type Entry = readonly [key: string, value: unknown];
type Resource = JsonObject & { readonly attributes: JsonObject };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isScalar = (value: unknown): boolean => value === null || typeof value !== "object";

const isResource = (value: unknown): value is Resource =>
  isObject(value) && typeof value["type"] === "string" && isObject(value["attributes"]);

const words = (key: string): ReadonlyArray<string> =>
  escapeControlCharacters(key)
    .split("_")
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());

const wordText = (word: string, capital: boolean): string =>
  ACRONYMS.has(word)
    ? word.toUpperCase()
    : capital
      ? `${word.charAt(0).toUpperCase()}${word.slice(1)}`
      : word;

/** `snake_case` as a sentence-case label. */
const label = (key: string): string =>
  words(key)
    .map((word, index) => wordText(word, index === 0))
    .join(" ");

/** `snake_case` as a Title Case column header, as every table header reads. */
const header = (key: string): string =>
  words(key)
    .map((word) => wordText(word, true))
    .join(" ");

const isUnixSeconds = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= UNIX_SECONDS_MIN &&
  value < UNIX_SECONDS_MAX;

const isoOfSeconds = (seconds: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000)).replace(".000Z", "Z");

const ageOf = (iso: string, now: number): Rich => {
  const age = formatAge(iso, now);
  if (age === "") return [{ text: iso }];
  return [muted(/^\d+s$/.test(age) ? "just now" : `${age} ago`)];
};

const numberText = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(SIGNIFICANT_DIGITS)));

/**
 * A scalar as people read it: states as `● Label`, moments (`*_at`) as an age, range bounds and
 * samples as exact UTC times, yes/no for booleans, and a dim dash for nothing.
 */
const scalar = (value: unknown, key: string, now: number): Rich => {
  if (value === null || value === undefined || value === "") return [muted("–")];
  if (typeof value === "boolean") return value ? [{ text: "Yes" }] : [muted("No")];
  const moment = key.endsWith("_at");
  if (typeof value === "number") {
    if (isUnixSeconds(value) && (moment || key === "start" || key === "end" || key === "timestamp"))
      return moment ? ageOf(isoOfSeconds(value), now) : [{ text: isoOfSeconds(value) }];
    return [{ text: numberText(value) }];
  }
  if (typeof value === "string") {
    if (STATE_KEY.test(key) && CODE.test(value)) return formatStatus(value);
    if (moment && ISO_TIMESTAMP.test(value)) return ageOf(value, now);
    return [{ text: escapeControlCharacters(value) }];
  }
  return [{ text: escapeControlCharacters(JSON.stringify(value) ?? "null") }];
};

/** The one-line value of `value`, or `undefined` when it needs rows of its own. */
const inline = (value: unknown, key: string, now: number): Rich | undefined => {
  if (isScalar(value) || value === undefined) return scalar(value, key, now);
  if (Array.isArray(value)) {
    if (value.length === 0) return [muted("–")];
    if (value.every(isScalar))
      return [{ text: value.map((item) => plainOf(scalar(item, key, now))).join(", ") }];
    return undefined;
  }
  return isObject(value) && Object.keys(value).length > 0 ? undefined : [muted("–")];
};

const line = (indent: number, text: Rich): Block => ({ _tag: "Lines", lines: [{ indent, text }] });

const blank: Block = { _tag: "Lines", lines: [{ indent: 0, text: [] }] };

const unionKeys = (items: ReadonlyArray<JsonObject>): ReadonlyArray<string> => [
  ...new Set(items.flatMap((item) => Object.keys(item))),
];

const table = (
  items: ReadonlyArray<JsonObject>,
  columns: ReadonlyArray<string>,
  indent: number,
  now: number,
): Block => {
  const headers = columns.map(header);
  const rows = items.map((item) => columns.map((column) => scalar(item[column], column, now)));
  const widths = headers.map((text, index) =>
    Math.max(text.length, ...rows.map((row) => plainOf(row[index] ?? []).length)),
  );
  return { _tag: "Table", indent, headers, widths, rows };
};

const isFlat = (items: ReadonlyArray<unknown>): items is ReadonlyArray<JsonObject> =>
  items.length > 0 && items.every((item) => isObject(item) && Object.values(item).every(isScalar));

/** Sample series keep their last samples in response order; other arrays show whole. */
const arrayBlocks = (
  key: string,
  items: ReadonlyArray<unknown>,
  indent: number,
  now: number,
): ReadonlyArray<Block> => {
  const limit = key === SAMPLE_SERIES_KEY ? SAMPLE_PREVIEW_LIMIT : items.length;
  const offset = Math.max(0, items.length - limit);
  const preview = items.slice(offset);
  const notice =
    offset === 0
      ? []
      : [
          line(indent, [
            muted(
              `Last ${preview.length} of ${items.length} samples. Use --output-format json for all of them.`,
            ),
          ]),
        ];
  if (isFlat(preview)) return [...notice, table(preview, unionKeys(preview), indent, now)];
  return [
    ...notice,
    ...preview.flatMap((item, index) => {
      const title = line(indent, [strong(`Item ${offset + index + 1}`)]);
      return isObject(item)
        ? [title, ...section(Object.entries(item), indent + STEP, now)]
        : section([[`item_${offset + index + 1}`, item]], indent, now);
    }),
  ];
};

/**
 * Label/value rows from `indent`, with nested values as titled groups below. Values line up at
 * the same column as the Target row whenever the labels fit.
 */
const section = (
  entries: ReadonlyArray<Entry>,
  indent: number,
  now: number,
): ReadonlyArray<Block> => {
  const blocks: Array<Block> = [];
  let rows: Array<{ readonly label: string; readonly value: Rich }> = [];
  const flush = () => {
    if (rows.length === 0) return;
    const labelWidth = Math.max(
      LABEL_WIDTH - (indent - GUTTER),
      ...rows.map((row) => row.label.length + 2),
    );
    blocks.push({ _tag: "Details", indent, labelWidth, rows });
    rows = [];
  };
  for (const [key, value] of entries) {
    const series = key === SAMPLE_SERIES_KEY && Array.isArray(value) && value.length > 0;
    const text = series ? undefined : inline(value, key, now);
    if (text !== undefined) {
      rows.push({ label: label(key), value: text });
      continue;
    }
    flush();
    blocks.push(line(indent, [strong(label(key))]));
    if (Array.isArray(value)) blocks.push(...arrayBlocks(key, value, indent + STEP, now));
    else if (isObject(value)) blocks.push(...section(Object.entries(value), indent + STEP, now));
  }
  flush();
  return blocks;
};

const resourceEntries = (resource: Resource): ReadonlyArray<Entry> => {
  const id = resource["id"];
  return [
    ...(id === undefined || id === null ? [] : ([["id", id]] as const)),
    ...Object.entries(resource.attributes).filter(([, value]) => value !== undefined),
  ];
};

const typeTitle = (resource: Resource): string => label(String(resource["type"]));

/** A list of resources: shared values once, a table of the short ones, then each long value. */
const resourceList = (data: ReadonlyArray<Resource>, now: number): ReadonlyArray<Block> => {
  const rows = data.map((resource) => Object.fromEntries(resourceEntries(resource)));
  const columns = unionKeys(rows);
  const wide = new Set(
    columns.filter((column) =>
      rows.some((row) => {
        const value = row[column];
        return !isScalar(value) || (typeof value === "string" && value.length > LONG_TEXT_LENGTH);
      }),
    ),
  );
  const short = columns.filter((column) => !wide.has(column));
  const shared =
    rows.length < 2
      ? []
      : short.filter(
          (column) =>
            column !== "id" &&
            rows.every((row) => row[column] !== undefined) &&
            new Set(rows.map((row) => JSON.stringify(row[column]))).size === 1,
        );
  const summary = short.filter((column) => !shared.includes(column));
  const details = data.flatMap((resource, index) => {
    const entries = resourceEntries(resource).filter(([key]) => wide.has(key));
    if (entries.length === 0) return [];
    const id = resource["id"];
    const name = id === undefined || id === null ? `item ${index + 1}` : String(id);
    return [
      blank,
      line(GUTTER, [strong(`${typeTitle(resource)} ${escapeControlCharacters(name)}`)]),
      ...section(entries, GUTTER, now),
    ];
  });
  const first = data[0];
  return [
    ...(first === undefined ? [] : [line(GUTTER, [strong(typeTitle(first))])]),
    ...section(
      shared.map((column) => [column, rows[0]?.[column]] as const),
      GUTTER,
      now,
    ),
    ...(summary.length === 0
      ? []
      : [...(shared.length === 0 ? [] : [blank]), table(rows, summary, GUTTER, now)]),
    ...details,
  ];
};

/**
 * A decoded API response as the next look's blocks: resources as titled label/value rows, lists
 * as tables, nested values as groups. `now` dates the ages of moments such as `observed_at`.
 */
export const responseBlocks = (value: unknown, now: number): ReadonlyArray<Block> => {
  const body = ((): ReadonlyArray<Block> => {
    if (isObject(value)) {
      const data = value["data"];
      if (Object.keys(value).length === 1 && data !== undefined) {
        if (Array.isArray(data) && data.length === 0) return [line(GUTTER, [muted("No results")])];
        const single = Array.isArray(data) && data.length === 1 ? data[0] : data;
        if (isResource(single))
          return [
            line(GUTTER, [strong(typeTitle(single))]),
            ...section(resourceEntries(single), GUTTER, now),
          ];
        if (Array.isArray(data) && data.every(isResource)) return resourceList(data, now);
      }
      const entries = Object.entries(value);
      return entries.length === 0 ? [line(GUTTER, [muted("–")])] : section(entries, GUTTER, now);
    }
    if (Array.isArray(value) && value.length > 0) return arrayBlocks("", value, GUTTER, now);
    return [line(GUTTER, rich(inline(value, "", now) ?? []))];
  })();
  return [blank, ...body];
};
