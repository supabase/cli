import { operationDefinitions, type ApiClient } from "@supabase/api/effect";
import { Effect, FileSystem, Option, Path, Result, Stdio } from "effect";
import { aqua, bold, yellow } from "../../../../command-internal/colors.ts";
import { functionsLocalConfigLoader } from "../../../../command-internal/functions-local-config.ts";
import { mapHttpError, sanitizeErrorBody } from "../../../../command-internal/http-errors.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { ComputeMigrateNoFunctionsError } from "../../../../shared/compute/compute.errors.ts";
import {
  buildFunctionsManifest,
  entrypointFor,
  encodeFunctionsManifest,
  FUNCTIONS_MANIFEST_FILE,
  FUNCTIONS_SUBDIR,
  type RemoteFunctionMetadata,
} from "../../../../shared/compute/functions-manifest.ts";
import { downloadFunctions } from "../../../../shared/functions/download.ts";
import { resolveEdgeRuntimeVersionPin } from "../../../../shared/functions/functions.shared.ts";
import { decodeFunctionsResponse } from "../../../functions/list/list.encoders.ts";
import {
  FunctionsListNetworkError,
  FunctionsListUnexpectedStatusError,
} from "../../../functions/list/list.errors.ts";
import { Output } from "../../../../shared/output/output.service.ts";

const mapListError = mapHttpError({
  networkError: FunctionsListNetworkError,
  statusError: FunctionsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list functions: ${cause}`,
  statusMessage: (status, body) => `unexpected list functions status ${status}: ${body}`,
});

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
    .pipe(Effect.catch(mapListError));
  const body = yield* response.text.pipe(
    Effect.mapError(
      (cause) => new FunctionsListNetworkError({ message: `failed to list functions: ${cause}` }),
    ),
  );
  if (response.status !== 200) {
    const sanitized = sanitizeErrorBody(body);
    return yield* new FunctionsListUnexpectedStatusError({
      status: response.status,
      body: sanitized,
      message: `unexpected list functions status ${response.status}: ${sanitized}`,
    });
  }
  const decoded = decodeFunctionsResponse(body);
  if (Result.isFailure(decoded)) {
    return yield* new FunctionsListNetworkError({ message: decoded.failure, decode: true });
  }
  const functions: ReadonlyArray<RemoteFunctionMetadata> = decoded.success.functions;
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

export interface MigratedFunctions {
  /** Slugs written into `functions.json`, in manifest order. */
  readonly served: ReadonlyArray<string>;
  /** Slugs that downloaded without an entrypoint, so the gateway cannot serve them. */
  readonly skipped: ReadonlyArray<string>;
  /** Slugs whose import map the gateway does not apply, since it runs them in one process. */
  readonly importMapSlugs: ReadonlyArray<string>;
}

/**
 * Downloads every function into `<destination>/functions/<slug>` and records what the gateway
 * serves in `<destination>/functions.json`.
 */
export const migrateFunctionsInto = Effect.fn("compute.new.migrate.download")(function* (input: {
  readonly api: ApiClient;
  readonly projectRef: string;
  readonly destination: string;
  readonly metadata: ReadonlyArray<RemoteFunctionMetadata>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* CommandSettings;
  const stdio = yield* Stdio.Stdio;
  const rawArgs = yield* stdio.args;
  const edgeRuntimeVersion = yield* resolveEdgeRuntimeVersionPin(settings.workdir);

  const functionsDir = path.join(input.destination, FUNCTIONS_SUBDIR);
  yield* fs.makeDirectory(functionsDir, { recursive: true });

  const result = yield* downloadFunctions(
    { functionName: Option.none(), useApi: false, useDocker: true },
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
  const manifest = buildFunctionsManifest(served);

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
    served: Object.keys(manifest.functions),
    skipped,
    importMapSlugs: Object.entries(manifest.functions)
      .filter(([, entry]) => entry.import_map_path !== undefined)
      .map(([slug]) => slug),
  } satisfies MigratedFunctions;
});
