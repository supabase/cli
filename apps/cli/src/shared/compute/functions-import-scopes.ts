import { parseJsonc } from "@supabase/config/internal";
import { Predicate, Result, Schema, type Path } from "effect";
import { FUNCTIONS_SUBDIR } from "./functions-manifest.ts";

/** The import-map fields of a function's `deno.json`, `deno.jsonc` or `import_map.json`. */
interface ImportMapDocument {
  readonly imports: Readonly<Record<string, string>>;
  readonly scopes: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** A `scopes` field of a Deno config: scope prefix to specifier mappings. */
export type ImportScopes = Readonly<Record<string, Readonly<Record<string, string>>>>;

const StringRecord = Schema.Record(Schema.String, Schema.String);
const ImportMapFields = Schema.Struct({
  imports: Schema.optionalKey(StringRecord),
  scopes: Schema.optionalKey(Schema.Record(Schema.String, StringRecord)),
});
const decodeFields = Schema.decodeUnknownResult(ImportMapFields);

/** Reads the import-map fields of `text`, tolerating comments; `undefined` when it is not a config document. */
export function parseImportMap(text: string): ImportMapDocument | undefined {
  const parsed = Result.try({ try: () => parseJsonc(text), catch: (cause) => cause });
  if (Result.isFailure(parsed) || !Predicate.isObject(parsed.success)) {
    return undefined;
  }
  const fields = decodeFields(parsed.success);
  return Result.isFailure(fields)
    ? undefined
    : { imports: fields.success.imports ?? {}, scopes: fields.success.scopes ?? {} };
}

const isRelative = (specifier: string) => specifier.startsWith("./") || specifier.startsWith("../");

/**
 * Re-expresses a path written relative to the file in `mapDir` (a compute-relative directory)
 * as one relative to the compute root. Absolute paths, URLs and `npm:`/`jsr:` specifiers pass
 * through, and a trailing slash is kept since it marks a directory mapping.
 */
function rebase(posix: Path.Path, mapDir: string, specifier: string): string {
  if (!isRelative(specifier)) {
    return specifier;
  }
  const joined = posix.normalize(posix.join(mapDir, specifier));
  const normalized = specifier.endsWith("/") && !joined.endsWith("/") ? `${joined}/` : joined;
  return normalized.startsWith("../") ? normalized : `./${normalized}`;
}

const rebaseMappings = (
  posix: Path.Path,
  mapDir: string,
  mappings: Readonly<Record<string, string>>,
) =>
  Object.fromEntries(
    Object.entries(mappings).map(([key, value]) => [
      rebase(posix, mapDir, key),
      rebase(posix, mapDir, value),
    ]),
  );

/**
 * The scopes that make `document` apply to one function only. Its `imports` become the scope
 * for `functions/<slug>/`, so a function imports the same bare name as its neighbour without
 * either seeing the other's mapping. Relative paths are rebased from the map's own directory
 * (`mapPath`, relative to the compute root) to the compute root, where the merged config lives.
 * `posix` is a POSIX `Path`, since these paths are forward-slash whatever platform runs the CLI.
 */
export function scopesForFunction(
  posix: Path.Path,
  slug: string,
  mapPath: string,
  document: ImportMapDocument,
): ImportScopes {
  const mapDir = posix.dirname(mapPath);
  const own = `./${FUNCTIONS_SUBDIR}/${slug}/`;
  const nested = Object.entries(document.scopes).map(([prefix, mappings]) => [
    rebase(posix, mapDir, prefix),
    rebaseMappings(posix, mapDir, mappings),
  ]);
  return {
    ...Object.fromEntries(nested),
    ...(Object.keys(document.imports).length === 0
      ? {}
      : { [own]: rebaseMappings(posix, mapDir, document.imports) }),
  };
}

const ConfigDocument = Schema.Record(Schema.String, Schema.Unknown);
const decodeConfig = Schema.decodeUnknownResult(Schema.fromJsonString(ConfigDocument));

/**
 * `template` (the gateway's `deno.json`) with `scopes` merged in under its own `scopes`.
 * The template's top-level `imports` stay as the fallback for functions with no map of their own.
 */
export function withImportScopes(template: string, scopes: ImportScopes): string {
  const base = decodeConfig(template);
  if (Result.isFailure(base) || Object.keys(scopes).length === 0) {
    return template;
  }
  const existing = Predicate.isObject(base.success["scopes"]) ? base.success["scopes"] : {};
  return `${JSON.stringify({ ...base.success, scopes: { ...existing, ...scopes } }, null, 2)}\n`;
}

/**
 * `config` (a compute's `deno.json`) without the scopes `scopesForFunction` produced for `slugs`,
 * so a re-pulled function does not keep mappings its new source no longer has.
 */
export function withoutImportScopes(config: string, slugs: ReadonlyArray<string>): string {
  const base = decodeConfig(config);
  if (Result.isFailure(base) || !Predicate.isObject(base.success["scopes"])) {
    return config;
  }
  const owned = slugs.map((slug) => `./${FUNCTIONS_SUBDIR}/${slug}/`);
  const kept = Object.entries(base.success["scopes"]).filter(
    ([prefix]) => !owned.some((own) => prefix.startsWith(own)),
  );
  if (kept.length === Object.keys(base.success["scopes"]).length) {
    return config;
  }
  const rest = Object.fromEntries(Object.entries(base.success).filter(([key]) => key !== "scopes"));
  return `${JSON.stringify(kept.length === 0 ? rest : { ...rest, scopes: Object.fromEntries(kept) }, null, 2)}\n`;
}
