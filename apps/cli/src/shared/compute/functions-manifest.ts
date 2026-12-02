import { Schema } from "effect";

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

/**
 * The manifest for `functions`, keyed by slug and sorted so the file diffs cleanly. A function
 * with no recorded `verify_jwt` is served with verification on, as the platform does.
 */
export function buildFunctionsManifest(
  functions: ReadonlyArray<RemoteFunctionMetadata>,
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
        ...(metadata.import_map_path ? { import_map_path: metadata.import_map_path } : {}),
      },
    ]);
  return { functions: Object.fromEntries(entries) };
}

export function encodeFunctionsManifest(manifest: FunctionsManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
