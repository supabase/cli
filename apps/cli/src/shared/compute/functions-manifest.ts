import { Result, Schema, type Path } from "effect";

/** The file name, at the compute root, that lists the functions the gateway serves. */
export const FUNCTIONS_MANIFEST_FILE = "functions.json";

/** The directory, under the compute root, that holds the downloaded function sources. */
export const FUNCTIONS_SUBDIR = "functions";

/** The remote metadata of one deployed function, as `functions list` reports it. */
export interface RemoteFunctionMetadata {
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly version: number;
  readonly verify_jwt?: boolean | undefined;
  readonly entrypoint_path?: string | undefined;
  readonly import_map_path?: string | null | undefined;
}

const FunctionEntry = Schema.Struct({
  name: Schema.String,
  /** Path of the function's entrypoint, relative to the compute root. */
  entrypoint: Schema.String,
  verify_jwt: Schema.Boolean,
  version: Schema.Finite,
  /** Path of the function's import map, relative to the compute root. */
  import_map_path: Schema.optionalKey(Schema.String),
});

/** Shape of `functions.json`. */
export const FunctionsManifest = Schema.Struct({
  functions: Schema.Record(Schema.String, FunctionEntry),
});

export type FunctionsManifest = typeof FunctionsManifest.Type;

/**
 * Where a downloaded function's entrypoint lands, relative to the compute root: `functions download`
 * extracts it as `<slug>/<entrypoint file name>`. The gateway's own `import()` needs a
 * forward-slash path whatever platform wrote the file.
 */
export function entrypointFor(metadata: RemoteFunctionMetadata): string {
  const remote = (metadata.entrypoint_path ?? "index.ts").replaceAll("\\", "/");
  const fileName = remote.slice(remote.lastIndexOf("/") + 1) || "index.ts";
  return `${FUNCTIONS_SUBDIR}/${metadata.slug}/${fileName}`;
}

function remoteToPosix(remote: string): string {
  if (!remote.startsWith("file://")) {
    return remote.replaceAll("\\", "/");
  }
  return decodeURIComponent(remote.slice("file://".length)).replaceAll("\\", "/");
}

/**
 * Where a function's import map lands relative to the compute root, or `undefined` when none is
 * recorded or it falls outside `functions/`. `import_map_path` is a path inside the temporary
 * directory the function was bundled from, like the entrypoint, so it is rebased the same way:
 * download extracts every file at its position relative to the entrypoint's directory.
 */
export function importMapFor(
  posix: Path.Path,
  metadata: RemoteFunctionMetadata,
): string | undefined {
  if (!metadata.import_map_path) {
    return undefined;
  }
  const entrypoint = remoteToPosix(metadata.entrypoint_path ?? "index.ts");
  const relative = posix.relative(
    posix.dirname(entrypoint),
    remoteToPosix(metadata.import_map_path),
  );
  const local = posix.normalize(posix.join(FUNCTIONS_SUBDIR, metadata.slug, relative));
  return local.startsWith(`${FUNCTIONS_SUBDIR}/`) ? local : undefined;
}

/**
 * The manifest for `functions`, keyed by slug and sorted so the file diffs cleanly. A function
 * with no recorded `verify_jwt` is served with verification on, as the platform does.
 * `importMaps` holds each function's compute-relative import map, by slug.
 */
export function buildFunctionsManifest(
  functions: ReadonlyArray<RemoteFunctionMetadata>,
  importMaps: Readonly<Record<string, string>> = {},
): FunctionsManifest {
  const entries = [...functions]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((metadata) => [
      metadata.slug,
      {
        name: metadata.name,
        entrypoint: entrypointFor(metadata),
        verify_jwt: metadata.verify_jwt ?? true,
        version: metadata.version,
        ...(importMaps[metadata.slug] === undefined
          ? {}
          : { import_map_path: importMaps[metadata.slug] }),
      },
    ]);
  return { functions: Object.fromEntries(entries) };
}

export function encodeFunctionsManifest(manifest: FunctionsManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const decodeManifest = Schema.decodeUnknownResult(Schema.fromJsonString(FunctionsManifest));

/** Reads a `functions.json`; `undefined` when `text` is not a manifest this CLI wrote. */
export function decodeFunctionsManifest(text: string): FunctionsManifest | undefined {
  const decoded = decodeManifest(text);
  return Result.isFailure(decoded) ? undefined : decoded.success;
}

/** `existing` with `added` laid over it by slug, re-sorted so the file diffs cleanly. */
export function mergeFunctionsManifest(
  existing: FunctionsManifest,
  added: FunctionsManifest,
): FunctionsManifest {
  const merged = { ...existing.functions, ...added.functions };
  return {
    functions: Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))),
  };
}

/** `manifest` without `slugs`. */
export function withoutFunctions(
  manifest: FunctionsManifest,
  slugs: ReadonlyArray<string>,
): FunctionsManifest {
  const removed = new Set(slugs);
  return {
    functions: Object.fromEntries(
      Object.entries(manifest.functions).filter(([slug]) => !removed.has(slug)),
    ),
  };
}
