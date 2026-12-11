import { BunPath } from "@effect/platform-bun";
import { operationDefinitions, type ApiClient } from "@supabase/api/effect";
import { Effect, FileSystem, Option, Path, Schema, Stdio } from "effect";
import { aqua, bold, yellow } from "../../../../../command-internal/colors.ts";
import { functionsLocalConfigLoader } from "../../../../../command-internal/functions-local-config.ts";
import { sanitizeErrorBody } from "../../../../../command-internal/http-errors.ts";
import { CommandSettings } from "../../../../../config/command-settings.service.ts";
import {
  ComputeMigrateFunctionNotFoundError,
  ComputeMigrateNoFunctionsError,
} from "../../../../../shared/compute/compute.errors.ts";
import {
  buildFunctionsManifest,
  entrypointFor,
  importMapFor,
  encodeFunctionsManifest,
  mergeFunctionsManifest,
  type FunctionsManifest,
  FUNCTIONS_MANIFEST_FILE,
  FUNCTIONS_SUBDIR,
  type RemoteFunctionMetadata,
} from "../../../../../shared/compute/functions-manifest.ts";
import {
  parseImportMap,
  scopesForFunction,
  withImportScopes,
  withoutImportScopes,
  type ImportScopes,
} from "../../../../../shared/compute/functions-import-scopes.ts";
import { downloadFunctions } from "../../../../../shared/functions/download.ts";
import { resolveEdgeRuntimeVersionPin } from "../../../../../shared/functions/functions.shared.ts";
import {
  FunctionsApiStatusError,
  FunctionsApiTransportError,
} from "../../../../../shared/functions/functions-api.errors.ts";
import { Output } from "../../../../../shared/output/output.service.ts";

const RemoteFunctions = Schema.Array(
  Schema.Struct({
    slug: Schema.String,
    name: Schema.String,
    status: Schema.String,
    version: Schema.Finite,
    verify_jwt: Schema.optionalKey(Schema.Boolean),
    entrypoint_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
    import_map_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeRemoteFunctions = Schema.decodeUnknownEffect(Schema.fromJsonString(RemoteFunctions));

/**
 * The deployed functions of `projectRef` with the settings the gateway needs (`verify_jwt`,
 * entrypoint, import map). Fails before anything is written when the project has none.
 */
export const fetchFunctionsMetadata = Effect.fn("compute.new.migrate.fetchMetadata")(function* (
  api: ApiClient,
  projectRef: string,
) {
  const response = yield* api
    .executeRaw(operationDefinitions.v1ListAllFunctions, { ref: projectRef })
    .pipe(
      Effect.mapError(
        (cause) =>
          new FunctionsApiTransportError({ message: `failed to list functions: ${String(cause)}` }),
      ),
    );
  const body = yield* response.text.pipe(
    Effect.mapError(
      (cause) =>
        new FunctionsApiTransportError({ message: `failed to list functions: ${String(cause)}` }),
    ),
  );
  if (response.status !== 200) {
    return yield* new FunctionsApiStatusError({
      status: response.status,
      message: `unexpected list functions status ${response.status}: ${sanitizeErrorBody(body)}`,
    });
  }
  const decoded = yield* decodeRemoteFunctions(body).pipe(
    Effect.mapError(
      (cause) =>
        new FunctionsApiStatusError({
          status: response.status,
          message: `failed to read functions list: ${cause.message}`,
          decode: true,
        }),
    ),
  );
  const functions: ReadonlyArray<RemoteFunctionMetadata> = decoded.map((entry) => ({
    ...entry,
    entrypoint_path: entry.entrypoint_path ?? undefined,
  }));
  yield* Effect.annotateCurrentSpan("function.count", functions.length);
  if (functions.length === 0) {
    return yield* new ComputeMigrateNoFunctionsError({
      detail: `Project ${projectRef} has no Edge Functions to migrate.`,
      suggestion:
        "Deploy a function with `supabase functions deploy`, or scaffold an empty compute with `supabase compute new`.",
    });
  }
  return functions;
});

/** Picker value for every function; `*` is not a valid slug, so it never collides with a function named `all`. */
const ALL_FUNCTIONS = "*";

/**
 * The functions named by `--function`, in the order given. Slugs are matched literally, so a
 * function deployed as `all` is selectable like any other.
 */
export const selectNamedFunctions = Effect.fn("compute.new.migrate.selectNamed")(function* (
  metadata: ReadonlyArray<RemoteFunctionMetadata>,
  requested: ReadonlyArray<string>,
) {
  const bySlug = new Map(metadata.map((entry) => [entry.slug, entry] as const));
  const unknown = [...new Set(requested)].filter((slug) => !bySlug.has(slug));
  if (unknown.length > 0) {
    return yield* new ComputeMigrateFunctionNotFoundError({
      detail: `The project has no deployed function named ${unknown.join(", ")}.`,
      suggestion: `Deployed functions: ${metadata.map((entry) => entry.slug).join(", ")}.`,
    });
  }
  return [...new Set(requested)].flatMap((slug) => {
    const entry = bySlug.get(slug);
    return entry === undefined ? [] : [entry];
  });
});

/** Asks which of `metadata` to migrate, with a search bar and an entry that selects them all. */
export const promptFunctionSelection = Effect.fn("compute.new.migrate.promptSelection")(function* (
  metadata: ReadonlyArray<RemoteFunctionMetadata>,
  options: {
    /** Slugs a compute already holds, flagged in the list. */
    readonly local?: ReadonlySet<string>;
    readonly message?: string;
  } = {},
) {
  const output = yield* Output;
  const sorted = metadata.toSorted((a, b) => a.slug.localeCompare(b.slug));
  const picked = yield* output.promptMultiSelect(
    options.message ?? "Which functions should this compute serve? Type to search.",
    [
      { value: ALL_FUNCTIONS, label: "All functions", hint: `${sorted.length} deployed` },
      ...sorted.map((entry) => ({
        value: entry.slug,
        label: entry.slug,
        hint: `${entry.verify_jwt === false ? "verify_jwt: off" : "verify_jwt: on"}${
          options.local?.has(entry.slug) === true ? ", already in this compute" : ""
        }`,
      })),
    ],
    { searchable: true, required: true, placeholder: "Search functions", stream: "stderr" },
  );
  if (picked.includes(ALL_FUNCTIONS)) {
    return sorted;
  }
  const chosen = new Set(picked);
  return sorted.filter((entry) => chosen.has(entry.slug));
});

export interface MigratedFunctions {
  /** Slugs written into `functions.json`, in manifest order. */
  readonly served: ReadonlyArray<string>;
  /** Slugs that downloaded without an entrypoint, so the gateway cannot serve them. */
  readonly skipped: ReadonlyArray<string>;
  /** Slugs whose own `imports` are scoped to them in the compute's `deno.json`. */
  readonly scopedSlugs: ReadonlyArray<string>;
  /** Slugs whose import map could not be read, so they resolve imports from the root `deno.json`. */
  readonly unreadableImportMaps: ReadonlyArray<string>;
}

/** Where Edge Runtime finds a function's config when no import map is recorded for it. */
const DISCOVERED_IMPORT_MAPS = ["deno.json", "deno.jsonc"] as const;

/**
 * Downloads the selected functions into `<destination>/functions/<slug>` and records what the gateway
 * serves in `<destination>/functions.json`.
 */
export const migrateFunctionsInto = Effect.fn("compute.new.migrate.download")(function* (input: {
  readonly api: ApiClient;
  readonly projectRef: string;
  readonly destination: string;
  readonly metadata: ReadonlyArray<RemoteFunctionMetadata>;
  /** The compute's current `functions.json`, which the downloaded functions are merged into. */
  readonly existing?: FunctionsManifest;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posix = yield* Effect.provide(Path.Path, BunPath.layerPosix);
  const settings = yield* CommandSettings;
  const stdio = yield* Stdio.Stdio;
  const rawArgs = yield* stdio.args;
  const edgeRuntimeVersion = yield* resolveEdgeRuntimeVersionPin(settings.workdir);

  const functionsDir = path.join(input.destination, FUNCTIONS_SUBDIR);
  yield* fs.makeDirectory(functionsDir, { recursive: true });

  const result = yield* downloadFunctions(
    {
      functionName: Option.none(),
      slugs: input.metadata.map((metadata) => metadata.slug),
      useApi: false,
      useDocker: true,
    },
    {
      api: input.api,
      projectRoot: settings.workdir,
      functionsDir,
      rawArgs,
      localConfigLoader: functionsLocalConfigLoader,
      edgeRuntimeVersion,
      styleEmphasis: (text) => bold(text),
      styleAqua: (text) => aqua(text),
      styleWarning: (text) => yellow(text),
      resolveProjectRef: Effect.succeed(input.projectRef),
    },
  );

  const downloaded = new Set(result.slugs);
  const candidates = input.metadata.filter((metadata) => downloaded.has(metadata.slug));
  const skipped: string[] = [];
  const served: RemoteFunctionMetadata[] = [];
  for (const metadata of candidates) {
    if (yield* fs.exists(path.join(input.destination, entrypointFor(metadata)))) {
      served.push(metadata);
    } else {
      skipped.push(metadata.slug);
    }
  }

  const importMaps: Record<string, string> = {};
  const scopes: Record<string, ImportScopes[string]> = {};
  const scopedSlugs: string[] = [];
  const unreadableImportMaps: string[] = [];
  for (const metadata of served) {
    const slug = metadata.slug;
    const recorded = importMapFor(posix, metadata);
    const candidates = [
      ...(recorded === undefined ? [] : [recorded]),
      ...DISCOVERED_IMPORT_MAPS.map((name) => `${FUNCTIONS_SUBDIR}/${slug}/${name}`),
    ];
    let mapPath: string | undefined;
    for (const candidate of candidates) {
      if (yield* fs.exists(path.join(input.destination, candidate))) {
        mapPath = candidate;
        break;
      }
    }
    if (mapPath === undefined) {
      continue;
    }
    importMaps[slug] = mapPath;
    const document = parseImportMap(
      yield* fs.readFileString(path.join(input.destination, mapPath)),
    );
    if (document === undefined) {
      unreadableImportMaps.push(slug);
      continue;
    }
    const functionScopes = scopesForFunction(posix, slug, mapPath, document);
    if (Object.keys(functionScopes).length > 0) {
      Object.assign(scopes, functionScopes);
      scopedSlugs.push(slug);
    }
  }
  const built = buildFunctionsManifest(served, importMaps);
  const manifest =
    input.existing === undefined ? built : mergeFunctionsManifest(input.existing, built);

  // Scopes of a re-downloaded function are replaced, not merged, so mappings its new source
  // dropped do not linger.
  const denoJson = path.join(input.destination, "deno.json");
  const currentConfig = yield* fs.readFileString(denoJson);
  const nextConfig = withImportScopes(
    withoutImportScopes(
      currentConfig,
      served.map((metadata) => metadata.slug),
    ),
    scopes,
  );
  if (nextConfig !== currentConfig) {
    yield* fs.writeFileString(denoJson, nextConfig);
  }

  if (skipped.length > 0) {
    const output = yield* Output;
    yield* output.raw(
      `${yellow("WARNING:")} skipped ${skipped.join(", ")}: no entrypoint was found after download.\n`,
      "stderr",
    );
  }

  yield* fs.writeFileString(
    path.join(input.destination, FUNCTIONS_MANIFEST_FILE),
    encodeFunctionsManifest(manifest),
  );

  return {
    served: served.map((metadata) => metadata.slug).toSorted((a, b) => a.localeCompare(b)),
    skipped,
    scopedSlugs,
    unreadableImportMaps,
  } satisfies MigratedFunctions;
});
