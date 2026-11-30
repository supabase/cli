import { operationDefinitions } from "@supabase/api/effect";
import { Array as Arr, Effect, FileSystem, Option, Predicate, Schema, SchemaIssue } from "effect";

import { Stdin } from "../../shared/runtime/stdin.service.ts";
import type { ApiFlagValue } from "./api-command-flags.ts";
import { readPointer, writePointer } from "./api-command-pointer.ts";
import { ApiCommandUsageError } from "../../command-internal/command-errors/api-command.errors.ts";
import type { ApiCommandEntry } from "./api-command.model.ts";
import { escapeControlCharacters } from "../../shared/output/escape-control-characters.ts";

/** Parsed flag values keyed by flag name; `None` means the flag was absent. */
export type ApiFlagValues = Readonly<Record<string, Option.Option<ApiFlagValue>>>;

const REDACTED_PREVIEW_VALUE = "[redacted]";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value);

/** The operation's typed definition; the entry names it as a key of `operationDefinitions`. */
export const definitionOf = (entry: Pick<ApiCommandEntry, "definition">) =>
  operationDefinitions[entry.definition];

const parseBodyText = Effect.fnUntraced(function* (text: string, source: string) {
  const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
    Effect.mapError(
      () =>
        new ApiCommandUsageError({
          message: `${source} is not valid JSON.`,
          suggestion: "Pass the whole request body as one JSON object.",
        }),
    ),
  );
  if (!isRecord(parsed)) {
    return yield* new ApiCommandUsageError({
      message: `${source} must be a JSON object.`,
      suggestion: "Pass the whole request body as one JSON object.",
    });
  }
  return parsed;
});

/** Reads the whole-body override from `--body` (JSON text) or `--file` (a JSON file, `-` for stdin). */
export const readBodyOverride = Effect.fn("api-command.read-body")(function* (input: {
  readonly body: Option.Option<string>;
  readonly file: Option.Option<string>;
}) {
  if (Option.isSome(input.body) && Option.isSome(input.file)) {
    return yield* new ApiCommandUsageError({
      message: "--body and --file cannot be used together.",
      suggestion: "Pass the request body with one of them.",
    });
  }
  if (Option.isSome(input.body)) {
    return Option.some(yield* parseBodyText(input.body.value, "--body"));
  }
  if (Option.isSome(input.file)) {
    const path = input.file.value;
    if (path === "-") {
      const stdin = yield* Stdin;
      const piped = yield* stdin.readPipedText;
      if (Option.isNone(piped)) {
        return yield* new ApiCommandUsageError({
          message: "--file - found no body on stdin.",
          suggestion: "Pipe the request body into the command, or pass --body.",
        });
      }
      return Option.some(yield* parseBodyText(piped.value, "--file -"));
    }
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path).pipe(
      Effect.mapError(
        () =>
          new ApiCommandUsageError({
            message: `Cannot read the --file body at ${path}.`,
            suggestion: "Check that the file exists and is readable.",
          }),
      ),
    );
    return Option.some(yield* parseBodyText(text, `--file ${path}`));
  }
  return Option.none<Readonly<Record<string, unknown>>>();
});

const initialBody = (entry: ApiCommandEntry): Readonly<Record<string, unknown>> | undefined => {
  if (entry.body === undefined) return undefined;
  return { data: { type: entry.body.type, attributes: {} } };
};

const parseJsonFlag = (flag: string, text: ApiFlagValue) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
    Effect.mapError(
      () =>
        new ApiCommandUsageError({
          message: `--${flag} is not valid JSON.`,
          suggestion: `Pass a JSON value and quote it for the shell, e.g. --${flag} '{"key":"value"}'.`,
        }),
    ),
  );

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * The flat operation input `{...bodyFields, ...query, ref, <path parameter>}`. A body
 * override is the starting point when given, else the synthesized envelope; only flags that were
 * passed are written, each at its own pointer. An override may only carry top-level fields the
 * request body declares, and the path values are applied last so body data cannot retarget the
 * request.
 */
export const assembleInput = Effect.fnUntraced(function* (
  entry: ApiCommandEntry,
  ref: string,
  flagValues: ApiFlagValues,
  bodyOverride: Option.Option<Readonly<Record<string, unknown>>>,
  argument?: string,
) {
  if (Option.isSome(bodyOverride)) {
    const { requestBody } = definitionOf(entry);
    const declared: ReadonlyArray<string> = requestBody.kind === "json" ? requestBody.fields : [];
    const unknown = Object.keys(bodyOverride.value).find((key) => !declared.includes(key));
    if (unknown !== undefined) {
      return yield* new ApiCommandUsageError({
        message: `--body/--file has the field ${encodeJsonString(unknown)}, which the request body does not take.`,
        suggestion:
          declared.length === 0
            ? "This command takes no request body."
            : `Top-level fields: ${declared.join(", ")}.`,
      });
    }
  }
  const jsonFlagNames = new Set(
    entry.flags.filter((flag) => flag.type === "json").map((flag) => flag.name),
  );
  let body: unknown = Option.getOrElse(bodyOverride, () => initialBody(entry));
  const query: Record<string, unknown> = {};
  const positional: Record<string, unknown> = {};
  for (const binding of entry.bindings) {
    if (binding.source === "argument") {
      if (argument !== undefined) {
        if (argument === "" || argument === "." || argument === "..") {
          return yield* new ApiCommandUsageError({
            message: `<${binding.argument}> must not be empty, "." or "..".`,
            suggestion: "Pass the identifier of the resource.",
          });
        }
        positional[binding.name] = argument;
      }
      continue;
    }
    if (binding.source !== "flag") continue;
    const value = flagValues[binding.flag];
    if (value === undefined || Option.isNone(value)) continue;
    if (binding.location === "query") query[binding.name] = value.value;
    if (binding.location === "body") {
      const parsed = jsonFlagNames.has(binding.flag)
        ? yield* parseJsonFlag(binding.flag, value.value)
        : value.value;
      body = writePointer(body, binding.pointer, parsed);
    }
  }
  return { ...(isRecord(body) ? body : {}), ...query, ref, ...positional };
});

type Path = ReadonlyArray<PropertyKey>;

/** Input fields of which a request needs at least one; a single path means that field is required. */
type Requirement = ReadonlyArray<Path>;

/** RFC 6901 pointer of `path`, encoded the way the binding pointers are. */
const pointerOf = (path: Path) =>
  path.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

/**
 * Requirements an issue tree reports missing: every required key is one requirement, and a union
 * whose branches each miss one key is one requirement of alternatives. `undefined` when the tree
 * holds any other failure.
 */
const missingKeyPaths = (
  issue: SchemaIssue.Issue,
  path: Path,
): ReadonlyArray<Requirement> | undefined => {
  switch (issue._tag) {
    case "MissingKey":
      return [[path]];
    case "Pointer":
      return missingKeyPaths(issue.issue, [...path, ...issue.path]);
    case "Filter":
    case "Encoding":
      return missingKeyPaths(issue.issue, path);
    case "Composite": {
      const requirements: Requirement[] = [];
      for (const child of issue.issues) {
        const childRequirements = missingKeyPaths(child, path);
        if (childRequirements === undefined) return undefined;
        requirements.push(...childRequirements);
      }
      return requirements.length === 0 ? undefined : requirements;
    }
    case "AnyOf": {
      const alternatives = new Map<string, Path>();
      for (const child of issue.issues) {
        const childRequirements = missingKeyPaths(child, path);
        if (childRequirements?.length !== 1) return undefined;
        for (const alternative of childRequirements[0]!) {
          alternatives.set(pointerOf(alternative), alternative);
        }
      }
      return alternatives.size === 0 ? undefined : [[...alternatives.values()]];
    }
    default:
      return undefined;
  }
};

/** The flag binding that supplies the input field at `path`, if one covers it. */
const flagAt = (entry: ApiCommandEntry, path: Path) => {
  const pointer = pointerOf(path);
  for (const binding of entry.bindings) {
    if (binding.source !== "flag") continue;
    if (binding.location === "body" && binding.pointer === pointer) return binding;
    if (binding.location === "query" && path.length === 1 && path[0] === binding.name) {
      return binding;
    }
  }
  return undefined;
};

/**
 * The CLI surface that supplies the input at `path`: a flag (followed by the JSON pointer inside
 * its value when the issue is nested), a positional argument, or the JSON pointer.
 */
const surfaceAt = (entry: ApiCommandEntry, path: Path): string => {
  const pointer = pointerOf(path);
  for (const binding of entry.bindings) {
    if (binding.source === "argument" && path[0] === binding.name) return `<${binding.argument}>`;
    if (binding.source !== "flag") continue;
    if (binding.location === "query" && path[0] === binding.name) return `--${binding.flag}`;
    if (
      binding.location === "body" &&
      (pointer === binding.pointer || pointer.startsWith(`${binding.pointer}/`))
    ) {
      const inner = pointer.slice(binding.pointer.length);
      return inner === "" ? `--${binding.flag}` : `--${binding.flag} ${inner}`;
    }
  }
  return pointer === "" ? "the request" : pointer;
};

const POSITIVE_INTEGER_PATTERN = "^[1-9]\\d*$";

/** Replaces the raw regular expression in a pattern failure with wording a user can act on. */
const readableMessage = (message: string): string => {
  const pattern = /^Expected a string matching the RegExp (.+)$/s.exec(message)?.[1];
  if (pattern === undefined) return message;
  return pattern === POSITIVE_INTEGER_PATTERN
    ? "Expected a positive integer"
    : `Expected a value matching ${pattern}`;
};

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();
const missingKeyMessage = formatIssues(new SchemaIssue.MissingKey(undefined)).issues[0]?.message;

const depthOf = (issue: SchemaIssue.Issue): number =>
  Math.max(0, ...formatIssues(issue).issues.map((found) => found.path?.length ?? 0));

/**
 * Keeps at each union only the branches whose failure reaches deepest into the input: the branch
 * the user selected, not the ones that fail on a key they did not supply.
 */
const closestBranches = (issue: SchemaIssue.Issue): SchemaIssue.Issue => {
  switch (issue._tag) {
    case "Pointer":
      return new SchemaIssue.Pointer(issue.path, closestBranches(issue.issue));
    case "Composite":
      return new SchemaIssue.Composite(
        issue.ast,
        Arr.map(issue.issues, closestBranches),
        issue.input,
      );
    case "AnyOf": {
      const branches = issue.issues.map(closestBranches);
      const deepest = Math.max(...branches.map(depthOf));
      return new SchemaIssue.AnyOf(
        issue.ast,
        branches.filter((branch) => depthOf(branch) === deepest),
        issue.input,
      );
    }
    default:
      return issue;
  }
};

/** One line per distinct failure, each naming the flag or argument that supplies the value. */
const describeIssues = (entry: ApiCommandEntry, issue: SchemaIssue.Issue): string => {
  const { issues } = formatIssues(closestBranches(issue));
  const failures = issues.some((found) => found.message !== missingKeyMessage)
    ? issues.filter((found) => found.message !== missingKeyMessage)
    : issues;
  const lines = new Set(
    failures.map((found) => {
      const path = (found.path ?? []).map((segment) =>
        typeof segment === "object" ? segment.key : segment,
      );
      return `${surfaceAt(entry, path)}: ${readableMessage(found.message)}`;
    }),
  );
  return [...lines].join("; ");
};

const invalidRequest = (entry: ApiCommandEntry, error: Schema.SchemaError) => {
  const requirements = missingKeyPaths(error.issue, []);
  const alternatives = requirements?.length === 1 ? requirements[0]! : undefined;
  if (alternatives !== undefined && alternatives.length > 1) {
    const bindings = alternatives.map((path) => flagAt(entry, path));
    if (bindings.every((binding) => binding !== undefined)) {
      const names = bindings.map((binding) => `--${binding.flag}`).join(", ");
      return new ApiCommandUsageError({
        message: `Pass at least one of ${names}`,
        suggestion: bindings.every((binding) => binding.location === "body")
          ? "Pass one of the flags, or include one of the fields in --body/--file."
          : "Pass one of the flags.",
      });
    }
  }
  const paths = requirements?.every((requirement) => requirement.length === 1)
    ? requirements.map((requirement) => requirement[0]!)
    : undefined;
  const missing = paths?.map((path) => flagAt(entry, path));
  if (missing !== undefined && missing.every((binding) => binding !== undefined)) {
    const names = missing.map((binding) => `--${binding.flag}`).join(", ");
    const plural = missing.length === 1 ? "" : "s";
    const allBody = missing.every((binding) => binding.location === "body");
    return new ApiCommandUsageError({
      message: `Missing required flag${plural} ${names}`,
      suggestion: allBody
        ? `Pass the flag${plural}, or include the field${plural} in --body/--file.`
        : `Pass the flag${plural}.`,
    });
  }
  return new ApiCommandUsageError({
    message: `The request is not valid: ${describeIssues(entry, error.issue)}`,
    suggestion: "Check the flags, or the --body/--file contents.",
  });
};

/**
 * Decodes an assembled input with the operation's input schema, rejecting unknown keys, so a
 * request that cannot be formed fails before consent or any network call.
 */
export const decodeInput = (entry: ApiCommandEntry, input: unknown) =>
  Schema.decodeUnknownEffect(definitionOf(entry).inputSchema, { onExcessProperty: "error" })(
    input,
  ).pipe(Effect.mapError((error) => invalidRequest(entry, error)));

/** What a request would send: method, path, query, headers and body, with sensitive flag values masked. */
export interface ApiRequestPreview {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body: unknown;
}

const pick = (source: object, keys: ReadonlyArray<string>): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    const value: unknown = Reflect.get(source, key);
    if (value !== undefined) picked[key] = value;
  }
  return picked;
};

/** Describes the request a decoded input would send. */
export const previewRequest = (entry: ApiCommandEntry, decoded: object): ApiRequestPreview => {
  const definition = definitionOf(entry);
  const path = definition.pathParams.reduce<string>(
    (current, name) =>
      current.replace(`{${name}}`, encodeURIComponent(String(Reflect.get(decoded, name)))),
    definition.path,
  );
  const sensitive = new Set(entry.flags.filter((flag) => flag.sensitive).map((flag) => flag.name));
  let body: unknown = null;
  if (definition.requestBody.kind === "json") {
    body = pick(decoded, definition.requestBody.fields);
    for (const binding of entry.bindings) {
      if (binding.location !== "body" || !sensitive.has(binding.flag)) continue;
      if (readPointer(body, binding.pointer) !== undefined) {
        body = writePointer(body, binding.pointer, REDACTED_PREVIEW_VALUE);
      }
    }
  }
  return {
    method: definition.method,
    path,
    query: pick(decoded, definition.queryParams),
    headers: pick(decoded, definition.headerParams),
    body,
  };
};

const detailLine = (name: string, value: unknown): string =>
  escapeControlCharacters(
    `${name}: ${typeof value === "string" ? value : (JSON.stringify(value) ?? "null")}`,
  );

/**
 * The `name: value` lines a consent prompt lists for a validated request: each path parameter
 * other than the project ref, each query parameter and each body field, with an envelope body
 * listing the fields of its `data.attributes`. Sensitive flag values stay masked.
 */
export const consentDetails = (entry: ApiCommandEntry, decoded: object): ReadonlyArray<string> => {
  const { pathParams } = definitionOf(entry);
  const preview = previewRequest(entry, decoded);
  const attributes = readPointer(preview.body, "/data/attributes");
  const bodyFields = isRecord(attributes) ? attributes : {};
  return [
    ...pathParams
      .filter((name) => name !== "ref")
      .map((name) => detailLine(name, Reflect.get(decoded, name))),
    ...Object.entries(preview.query).map(([name, value]) => detailLine(name, value)),
    ...Object.entries(bodyFields).map(([name, value]) => detailLine(name, value)),
  ];
};
