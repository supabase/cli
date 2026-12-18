import { type CliConfig, CliConfigSchema } from "@supabase/config/effect";
import * as Platform from "../shared/runtime/platform.ts";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { escapeControlCharacters } from "../shared/output/escape-control-characters.ts";
import { Output } from "../shared/output/output.service.ts";
import { resolveYesWithProjectEnv } from "./global-flags.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { bold, yellow } from "./colors.ts";
import { describeConfigLoadFailure, loadResolvedConfigContext } from "./resolved-config-context.ts";
import { isConfigValueFailure } from "./config-value-passthrough.ts";
import { loadCliProjectEnvFiles } from "../shared/config/cli-config-env.ts";
import { promptYesNo } from "./prompt-yes-no.ts";
import {
  resolveStorageCredentials,
  validateLocalStorageConfig,
  withStorageGatewayFetch,
  type StorageCredentials,
} from "./storage-credentials.ts";
import { currentStackBackend } from "./stack-backend.ts";
import { stackRequireSelected } from "./stack-local-database.ts";
import { type ConfigFileRef, configFileRefOf, DEFAULT_CONFIG_FILE } from "./config-advice.ts";
import { withStackStorageGuidance } from "./stack-storage.ts";
import { parseFileSizeLimit, resolveBucketProps } from "./storage-bucket-config.ts";
import {
  type StorageGateway,
  type UpsertBucketProps,
  makeStorageGateway,
} from "./storage-gateway.ts";
import type { StorageGatewayError } from "./storage-gateway.errors.ts";
import { contentTypeForUpload, readSniffBytes } from "./storage-content-type.ts";
import {
  isLocalVectorBucketsUnavailable,
  isVectorBucketsFeatureNotEnabled,
} from "../commands/seed/buckets/buckets.classify.ts";
import { SeedConfigLoadError } from "../commands/seed/buckets/buckets.errors.ts";
import { describeConfigParseError } from "./workdir-project.ts";
import { bucketObjectKey } from "../commands/seed/buckets/buckets.upload.ts";
import { canonicalPathForContainment, isPathContainedInRoot } from "./path-containment.ts";

// Re-exported so `stack start` can report a project-context config-load failure with the
// same tag `seedBucketsRun` itself fails with, without importing across command boundaries.
export { SeedConfigLoadError };

const UPLOAD_CONCURRENCY = 5;

/** Whether `[storage.buckets]` or `[storage.vector.buckets]` declares anything to seed. */
export const hasConfiguredBuckets = (config: CliConfig): boolean =>
  Object.keys(config.storage.buckets ?? {}).length > 0 ||
  Object.keys(config.storage.vector.buckets).length > 0;

// OS metadata files (macOS Finder, Windows Explorer) that must never be uploaded as seeded
// objects.
const osJunkFileNames = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

// Validates `[storage.buckets]` names before any Storage API call; vector and analytics
// bucket names are not validated here.
const BUCKET_NAME_PATTERN = /^(?:[0-9A-Za-z_]|!|-|\.|\*|'|\(|\)| |&|\$|@|=|;|:|\+|,|\?)*$/;

// Kept as a literal string (not derived from `BUCKET_NAME_PATTERN.source`) to keep the error
// message's regex text stable.
const BUCKET_NAME_PATTERN_SOURCE = "^(\\w|!|-|\\.|\\*|'|\\(|\\)| |&|\\$|@|=|;|:|\\+|,|\\?)*$";

const validateBucketName = Effect.fnUntraced(function* (name: string) {
  if (!BUCKET_NAME_PATTERN.test(name)) {
    return yield* new SeedConfigLoadError({
      message: `Invalid Bucket name: ${name}. Only lowercase letters, numbers, dots, hyphens, and spaces are allowed. (${BUCKET_NAME_PATTERN_SOURCE})`,
    });
  }
});

interface CollectedFile {
  readonly absPath: string;
  readonly displayPath: string;
}

interface SeedObject extends CollectedFile {
  readonly key: string;
  readonly metadata: Schema.JsonObject | undefined;
}

/* Relative config paths resolve under `supabase/`; absolute paths are used as-is. */
const resolveSupabasePath = (path: Path.Path, workdir: string, configured: string): CollectedFile =>
  path.isAbsolute(configured)
    ? { absPath: configured, displayPath: configured }
    : {
        absPath: path.join(workdir, "supabase", configured),
        displayPath: path.join("supabase", configured),
      };

/** Mutable run summary, emitted as the structured result in json/stream-json mode. */
interface SeedSummary {
  readonly buckets_created: Array<string>;
  readonly buckets_updated: Array<string>;
  readonly buckets_skipped: Array<string>;
  readonly vector_created: Array<string>;
  readonly vector_pruned: Array<string>;
  vector_skipped: boolean;
  readonly objects_uploaded: Array<string>;
  readonly analytics_created: Array<string>;
  readonly analytics_pruned: Array<string>;
}

function emptySummary(): SeedSummary {
  return {
    buckets_created: [],
    buckets_updated: [],
    buckets_skipped: [],
    vector_created: [],
    vector_pruned: [],
    vector_skipped: false,
    objects_uploaded: [],
    analytics_created: [],
    analytics_pruned: [],
  };
}

/** Names present only in the configured or existing bucket lists, without duplicates. */
const bucketChanges = (
  configuredNames: ReadonlyArray<string>,
  existingNames: ReadonlyArray<string>,
) => {
  const configured = new Set(configuredNames);
  const existing = new Set(existingNames);
  return {
    toCreate: new Set(configuredNames.filter((name) => !existing.has(name))),
    toDelete: [...existing].filter((name) => !configured.has(name)),
  };
};

// Embedded-default config, decoded from an empty object — the same decoding the loader
// uses internally. A missing `config.toml` behaves like this default rather than aborting.
const decodeDefaultCliConfig = Schema.decodeUnknownSync(CliConfigSchema);

/**
 * Core of `seed buckets`, shared by the `seed buckets` command and `db reset --local`: loads
 * config (merging `[remotes.<ref>]` for a non-empty `projectRef`), validates bucket config,
 * then upserts buckets + objects against the Storage service gateway.
 *
 * `emitSummary` gates the stdout summary; `interactive` (default `true`) gates overwrite/prune
 * prompts. The caller owns project-ref resolution, cache writes, and telemetry.
 */
export const seedBucketsRun = Effect.fnUntraced(function* <
  EA = never,
  RA = never,
  EC = never,
  RC = never,
>(opts: {
  readonly projectRef: string;
  readonly emitSummary: boolean;
  readonly interactive?: boolean;
  /**
   * Pre-resolved auto-confirm value. `db reset` passes its own value (resolved with the
   * nested project `.env` already loaded) since the internal fallback below only loads
   * whatever the standalone `seed buckets` command's own project would supply. When omitted,
   * falls back to `resolveYesWithProjectEnv`, loading the project env itself.
   */
  readonly yes?: boolean;
  /**
   * Skips this function's own resolved config load in favor of a config the caller already
   * resolved through its own nested-env walk, so a fresh reload here can't drop an override
   * that exists only in the shell/dotenv, not in `config.toml`.
   */
  readonly resolvedConfig?: {
    readonly config: CliConfig;
    readonly document: Record<string, unknown> | undefined;
  };
  /**
   * Already-resolved nested project dotenv map, when the caller's own config resolution
   * walked it (`db reset`, `start`) — same passthrough idea as `resolvedConfig`. When
   * omitted, loaded once below and shared by the `SUPABASE_YES` fallback and the storage
   * credentials `SUPABASE_API_*` fold.
   */
  readonly projectEnvValues?: Readonly<Record<string, string>>;
  /**
   * Pre-resolved Storage credentials from an already-open stack handle, bypassing
   * {@link resolveStorageCredentials}.
   */
  readonly credentials?: StorageCredentials;
  /** Explicit project root for config/env loading and `objects_path` resolution. */
  readonly workdir?: string;
  /** The project config file named in prune messages; defaults to the loaded config, else the default config file. */
  readonly configFile?: ConfigFileRef;
  /**
   * When true, overwrite/prune decisions resolve from consent alone and no prompt runs, so the
   * caller cannot consume a line of its parent's stdin. `start` sets this: it has already
   * decided (prune only on explicit `--yes`/`SUPABASE_YES`), and a bounded read on fd 0 there
   * would swallow the next line of a `curl … | bash` script. Declined prunes say so instead.
   */
  readonly promptless?: boolean;
  /** Selector flags, with a leading space, that keep a printed `seed buckets` hint on the caller's stack. */
  readonly stackFlags?: string;
  /** Announces the local Storage endpoint as the run's target once its URL is known. */
  readonly announceLocalEndpoint?: (baseUrl: string) => Effect.Effect<void, EA, RA>;
  /**
   * Asks for consent to the hosted plan's writes before the first one. One answer covers every
   * bucket overwrite and prune, so no per-bucket prompt follows it.
   */
  readonly confirmHostedWrites?: (details: ReadonlyArray<string>) => Effect.Effect<unknown, EC, RC>;
}) {
  const output = yield* Output;
  const cliSettings = yield* CommandSettings;
  const workdir = opts.workdir ?? cliSettings.workdir;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
  const { projectRef, emitSummary } = opts;
  const interactive = opts.interactive ?? true;
  const promptless = opts.promptless ?? false;

  // Skipped when the caller already supplied `resolvedConfig`. A missing config file behaves as
  // the embedded defaults, not an early exit: local + no-config falls into the no-op
  // short-circuit below, while `--linked` + no-config still falls through to the remote path so
  // auth/project/API failures surface.
  const context =
    opts.resolvedConfig !== undefined
      ? undefined
      : yield* loadResolvedConfigContext(
          workdir,
          projectRef === "" ? Option.none() : Option.some(projectRef),
        ).pipe(
          Effect.catchTag(
            "CliConfigParseError",
            (cause) =>
              new SeedConfigLoadError({
                message: describeConfigParseError(workdir, cause),
              }),
          ),
          Effect.mapError((cause) =>
            cause instanceof SeedConfigLoadError || isConfigValueFailure(cause)
              ? cause
              : new SeedConfigLoadError({ message: describeConfigLoadFailure(cause) }),
          ),
        );
  const projectEnvValues =
    opts.projectEnvValues ??
    context?.projectEnvValues ??
    (yield* loadCliProjectEnvFiles(workdir).pipe(
      Effect.map((loaded) => loaded.values),
      Effect.mapError((cause) => new SeedConfigLoadError({ message: cause.message })),
    ));
  // `--yes` OR `SUPABASE_YES`.
  const yes = opts.yes ?? (yield* resolveYesWithProjectEnv(projectEnvValues));
  const configPath =
    opts.configFile?.path ??
    (context === undefined
      ? DEFAULT_CONFIG_FILE.path
      : configFileRefOf(path, workdir, context.resolvedConfig).path);
  const config = opts.resolvedConfig?.config ?? context?.config ?? decodeDefaultCliConfig({});
  const document = opts.resolvedConfig?.document ?? context?.document;

  // Printed whenever a `[remotes.*]` block matched the linked ref; stderr in all output modes.
  const appliedRemote = Option.getOrUndefined(
    context?.resolvedConfig.appliedRemote ?? Option.none(),
  );
  if (appliedRemote !== undefined) {
    yield* output.raw(`Loading config override: [remotes.${appliedRemote}]\n`, "stderr");
  }
  const bucketsConfig = config.storage.buckets ?? {};
  const bucketNames = Object.keys(bucketsConfig);
  const vectorEnabled = config.storage.vector.enabled;
  const vectorBucketNames = Object.keys(config.storage.vector.buckets);
  const hasVectorBuckets = vectorBucketNames.length > 0;

  // Config-load-time validations run before the no-op short-circuit, so an invalid value
  // fails even when there's nothing to seed.
  for (const name of bucketNames) {
    yield* validateBucketName(name);
  }

  // Storage-level file_size_limit, parsed unconditionally.
  const storageFileSizeLimitBytes = yield* parseFileSizeLimitOrFail(config.storage.file_size_limit);

  // Per-bucket props (sizes parsed before any Storage call).
  const bucketPropsByName = new Map<string, UpsertBucketProps>();
  for (const [name, bucket] of Object.entries(bucketsConfig)) {
    bucketPropsByName.set(
      name,
      yield* computeBucketProps(document, name, bucket, storageFileSizeLimitBytes),
    );
  }

  // Short-circuit: nothing to seed (ref present → never short-circuits).
  if (projectRef === "" && !hasConfiguredBuckets(config)) {
    // Config validation (SUPABASE_API_*/SUPABASE_AUTH_* overrides, TLS cert/key pairing)
    // still runs here even with nothing to seed; it's validate-only — the seeding path
    // re-resolves these values through `resolveStorageCredentials`. The stack backend never
    // consults these legacy-only inputs; it only checks that a selected stack exists.
    const backend = yield* currentStackBackend;
    if (backend.kind === "stack") yield* stackRequireSelected;
    else yield* validateLocalStorageConfig();
    if (emitSummary && output.format !== "text") {
      yield* output.success("", { ...emptySummary() });
    }
    return;
  }

  /* An invalid manifest fails before any credential lookup or Storage request. Files of a
     bucket with a manifest are collected here, so their skip notices print before bucket setup. */
  const plannedObjects = yield* planObjectUploads(
    fs,
    { path, posixPath },
    output,
    workdir,
    bucketsConfig,
  );

  // Build the Storage service-gateway client (local or remote).
  const credentials = opts.credentials ?? (yield* resolveStorageCredentials({ projectRef }));
  if (projectRef === "" && opts.announceLocalEndpoint !== undefined) {
    yield* opts.announceLocalEndpoint(credentials.baseUrl);
  }

  // Gateway operations use plain `globalThis.fetch` instead of the DoH fetch, with the Kong CA in
  // `FetchHttpClient.RequestInit` for local + https; the api-keys lookup in
  // `resolveStorageCredentials` runs before this scope, so it still honors `--dns-resolver https`.
  const gatewayOps = Effect.gen(function* () {
    const gateway = yield* makeStorageGateway({
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
      userAgent: cliSettings.userAgent,
    });

    const summary = emptySummary();

    const existingBuckets = yield* gateway.listBuckets;

    // A hosted run never prompts per item: one consent covers every overwrite and prune.
    const confirmHostedWrites = projectRef === "" ? undefined : opts.confirmHostedWrites;
    if (confirmHostedWrites !== undefined) {
      const details = yield* planHostedWrites(
        gateway,
        config,
        bucketPropsByName,
        existingBuckets,
        configPath,
      );
      if (details.length > 0) yield* confirmHostedWrites(details);
    }
    const approved = confirmHostedWrites !== undefined || yes;
    const skipPrompts = confirmHostedWrites !== undefined || promptless;

    yield* upsertBuckets(
      output,
      approved,
      interactive,
      skipPrompts,
      gateway,
      existingBuckets,
      bucketPropsByName,
      summary,
    );

    // Upsert analytics buckets (remote --linked only).
    if (config.storage.analytics.enabled && projectRef !== "") {
      yield* output.raw("Updating analytics buckets...\n", "stderr");
      yield* upsertAnalyticsBuckets(
        output,
        approved,
        interactive,
        skipPrompts,
        gateway,
        Object.keys(config.storage.analytics.buckets),
        summary,
        configPath,
      );
    }

    // Upsert vector buckets (local), with graceful skip on unavailability.
    if (vectorEnabled && hasVectorBuckets) {
      yield* output.raw("Updating vector buckets...\n", "stderr");
      yield* upsertVectorBuckets(
        output,
        approved,
        interactive,
        skipPrompts,
        gateway,
        vectorBucketNames,
        summary,
        configPath,
        opts.stackFlags ?? "",
      ).pipe(Effect.catch((error) => handleVectorError(output, error, summary)));
    }

    // Upload objects for each bucket with a configured objects_path.
    yield* uploadObjects(
      fs,
      { path, posixPath },
      output,
      gateway,
      workdir,
      bucketsConfig,
      plannedObjects,
      summary,
    );

    // Machine-readable summary; text mode emits nothing extra.
    if (emitSummary && output.format !== "text") {
      yield* output.success("", { ...summary });
    }
  });

  yield* withStackStorageGuidance({ local: projectRef === "" }, gatewayOps).pipe(
    withStorageGatewayFetch(credentials.localKongCa),
  );
});

type BucketsConfig = Readonly<
  Record<
    string,
    {
      readonly public: boolean;
      readonly file_size_limit: string;
      readonly allowed_mime_types: ReadonlyArray<string>;
      readonly objects_path: string;
      readonly objects_metadata_path?: string;
    }
  >
>;

// Parses a `file_size_limit` string to bytes, mapping a parse failure to a config-load error.
const parseFileSizeLimitOrFail = (value: string) =>
  Effect.try({
    try: () => parseFileSizeLimit(value),
    catch: (cause) =>
      new SeedConfigLoadError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

const computeBucketProps = (
  document: Record<string, unknown> | undefined,
  name: string,
  bucket: BucketsConfig[string],
  storageFileSizeLimitBytes: number,
) =>
  Effect.try({
    try: () => resolveBucketProps({ document, name, bucket, storageFileSizeLimitBytes }),
    catch: (cause) =>
      new SeedConfigLoadError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

type ExistingBucket = { readonly id: string; readonly name: string };

// `propsByName` is precomputed and size-validated before this runs.
const upsertBuckets = Effect.fnUntraced(function* (
  output: typeof Output.Service,
  yes: boolean,
  interactive: boolean,
  promptless: boolean,
  gateway: StorageGateway,
  existing: ReadonlyArray<ExistingBucket>,
  propsByName: ReadonlyMap<string, UpsertBucketProps>,
  summary: SeedSummary,
) {
  const byName = new Map(existing.map((b) => [b.name, b.id]));

  for (const [name, props] of propsByName) {
    const bucketId = byName.get(name);
    if (bucketId !== undefined) {
      const overwrite = promptless
        ? true
        : yield* promptYesNo(
            output,
            yes,
            `Bucket ${bold(bucketId)} already exists. Do you want to overwrite its properties?`,
            true,
            interactive,
          );
      if (!overwrite) {
        summary.buckets_skipped.push(bucketId);
        continue;
      }
      yield* output.raw(`Updating Storage bucket: ${bucketId}\n`, "stderr");
      yield* gateway.updateBucket(bucketId, props);
      summary.buckets_updated.push(bucketId);
    } else {
      yield* output.raw(`Creating Storage bucket: ${name}\n`, "stderr");
      yield* gateway.createBucket(name, props);
      summary.buckets_created.push(name);
    }
  }
});

const upsertVectorBuckets = Effect.fnUntraced(function* (
  output: typeof Output.Service,
  yes: boolean,
  interactive: boolean,
  promptless: boolean,
  gateway: StorageGateway,
  configuredNames: ReadonlyArray<string>,
  summary: SeedSummary,
  configPath: string,
  stackFlags: string,
) {
  const existing = yield* gateway.listVectorBuckets;
  const { toCreate, toDelete } = bucketChanges(configuredNames, existing);

  for (const name of configuredNames) {
    if (!toCreate.has(name)) {
      yield* output.raw(`Bucket already exists: ${name}\n`, "stderr");
      continue;
    }
    yield* output.raw(`Creating vector bucket: ${name}\n`, "stderr");
    yield* gateway.createVectorBucket(name);
    summary.vector_created.push(name);
  }

  for (const name of toDelete) {
    const prune = promptless
      ? yes
      : yield* promptYesNo(
          output,
          yes,
          `Bucket ${bold(name)} not found in ${bold(configPath)}. Do you want to prune it?`,
          false,
          interactive,
        );
    if (!prune) {
      if (promptless || !interactive) {
        yield* output.raw(
          `Keeping vector bucket ${bold(name)}: not declared in ${bold(configPath)}. Run ${bold(`supabase seed buckets${stackFlags}`)} to prune.\n`,
          "stderr",
        );
      }
      continue;
    }
    yield* output.raw(`Pruning vector bucket: ${name}\n`, "stderr");
    yield* gateway.deleteVectorBucket(name);
    summary.vector_pruned.push(name);
  }
});

const upsertAnalyticsBuckets = Effect.fnUntraced(function* (
  output: typeof Output.Service,
  yes: boolean,
  interactive: boolean,
  promptless: boolean,
  gateway: StorageGateway,
  configuredNames: ReadonlyArray<string>,
  summary: SeedSummary,
  configPath: string,
) {
  const existing = yield* gateway.listAnalyticsBuckets;
  const { toCreate, toDelete } = bucketChanges(configuredNames, existing);

  for (const name of configuredNames) {
    if (!toCreate.has(name)) {
      yield* output.raw(`Bucket already exists: ${name}\n`, "stderr");
      continue;
    }
    yield* output.raw(`Creating analytics bucket: ${name}\n`, "stderr");
    yield* gateway.createAnalyticsBucket(name);
    summary.analytics_created.push(name);
  }

  for (const name of toDelete) {
    const prune = promptless
      ? yes
      : yield* promptYesNo(
          output,
          yes,
          `Bucket ${bold(name)} not found in ${bold(configPath)}. Do you want to prune it?`,
          false,
          interactive,
        );
    if (!prune) {
      if (promptless) {
        yield* output.raw(
          `Keeping analytics bucket ${bold(name)}: not declared in ${bold(configPath)}. Run ${bold("supabase seed buckets")} to prune.\n`,
          "stderr",
        );
      }
      continue;
    }
    yield* output.raw(`Pruning analytics bucket: ${name}\n`, "stderr");
    yield* gateway.deleteAnalyticsBucket(name);
    summary.analytics_pruned.push(name);
  }
});

const joinNames = (names: ReadonlyArray<string>): string => names.join(", ");

/**
 * The hosted writes `seedBucketsRun` is about to make, as consent detail lines; empty when it
 * would write nothing. Reads the remote bucket lists but changes nothing.
 */
const planHostedWrites = Effect.fnUntraced(function* (
  gateway: StorageGateway,
  config: CliConfig,
  propsByName: ReadonlyMap<string, UpsertBucketProps>,
  existingBuckets: ReadonlyArray<ExistingBucket>,
  configPath: string,
) {
  const details: Array<string> = [];
  const existing = new Set(existingBuckets.map((bucket) => bucket.name));
  const configured = [...propsByName.keys()];
  const create = configured.filter((name) => !existing.has(name));
  const overwrite = configured.filter((name) => existing.has(name));
  if (create.length > 0) details.push(`Create buckets: ${joinNames(create)}`);
  if (overwrite.length > 0)
    details.push(`Overwrite the properties of buckets: ${joinNames(overwrite)}`);

  const withObjects = Object.entries(config.storage.buckets ?? {})
    .filter(([, bucket]) => bucket.objects_path.length > 0)
    .map(([name]) => name);
  if (withObjects.length > 0) {
    details.push(
      `Upload objects, overwriting existing ones, to buckets: ${joinNames(withObjects)}`,
    );
  }

  if (config.storage.analytics.enabled) {
    const declared = Object.keys(config.storage.analytics.buckets);
    const present = yield* gateway.listAnalyticsBuckets;
    const { toCreate: created, toDelete: pruned } = bucketChanges(declared, present);
    if (created.size > 0) details.push(`Create analytics buckets: ${joinNames([...created])}`);
    if (pruned.length > 0) {
      details.push(`Delete analytics buckets not declared in ${configPath}: ${joinNames(pruned)}`);
    }
  }

  const declaredVector = Object.keys(config.storage.vector.buckets);
  if (config.storage.vector.enabled && declaredVector.length > 0) {
    const listed = yield* gateway.listVectorBuckets.pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          isVectorBucketsFeatureNotEnabled(error.message) ||
          isLocalVectorBucketsUnavailable(error.message),
        () => Effect.succeed(Option.none<ReadonlyArray<string>>()),
      ),
    );
    if (Option.isSome(listed)) {
      const { toCreate: created, toDelete: pruned } = bucketChanges(declaredVector, listed.value);
      if (created.size > 0) details.push(`Create vector buckets: ${joinNames([...created])}`);
      if (pruned.length > 0) {
        details.push(`Delete vector buckets not declared in ${configPath}: ${joinNames(pruned)}`);
      }
    }
  }
  return details;
});

/**
 * On `FeatureNotEnabled` or local-unavailable errors, prints the matching warning and
 * continues (object upload still runs); any other error propagates.
 */
const handleVectorError = Effect.fnUntraced(function* (
  output: typeof Output.Service,
  error: StorageGatewayError,
  summary: SeedSummary,
) {
  if (isVectorBucketsFeatureNotEnabled(error.message)) {
    yield* output.raw(
      `${yellow("WARNING:")} Vector buckets are not available in this project's region yet. Skipping vector bucket seeding.\n`,
      "stderr",
    );
    summary.vector_skipped = true;
    return;
  }
  if (isLocalVectorBucketsUnavailable(error.message)) {
    yield* output.raw(
      `${yellow("WARNING:")} Vector buckets are not available in the local storage service. If this project is linked, run \`supabase link\` to update service versions, then restart the local stack. Skipping vector bucket seeding.\n`,
      "stderr",
    );
    summary.vector_skipped = true;
    return;
  }
  return yield* error;
});

const uploadObjects = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  { path, posixPath }: { readonly path: Path.Path; readonly posixPath: Path.Path },
  output: typeof Output.Service,
  gateway: StorageGateway,
  workdir: string,
  bucketsConfig: BucketsConfig,
  plannedObjects: ReadonlyMap<string, ReadonlyArray<SeedObject>>,
  summary: SeedSummary,
) {
  for (const [name, bucket] of Object.entries(bucketsConfig)) {
    const objectsPath = bucket.objects_path;
    if (objectsPath.length === 0) {
      continue;
    }
    const files =
      plannedObjects.get(name) ??
      (yield* collectSeedObjects(
        fs,
        { path, posixPath },
        output,
        resolveSupabasePath(path, workdir, objectsPath),
      ));
    yield* Effect.forEach(
      files,
      (file) =>
        Effect.gen(function* () {
          const dstPath = posixPath.join(name, file.key);
          yield* output.raw(`Uploading: ${file.displayPath} => ${dstPath}\n`, "stderr");
          // Content type is sniffed from the first 512 bytes, refining only a generic
          // text/plain by file extension.
          const sniff = yield* readSniffBytes(fs, file.absPath);
          yield* gateway.uploadObject(dstPath, file.absPath, {
            contentType: contentTypeForUpload(path, sniff, file.absPath),
            cacheControl: "max-age=3600",
            overwrite: true,
            metadata: file.metadata,
          });
          summary.objects_uploaded.push(dstPath);
        }),
      { concurrency: UPLOAD_CONCURRENCY },
    );
  }
});

/* The reason can quote manifest keys, so control characters in it are escaped. */
const invalidObjectsMetadata = (bucket: string, reason: string) =>
  new SeedConfigLoadError({
    message: `Invalid objects_metadata_path for bucket ${bucket}: ${escapeControlCharacters(reason)}`,
  });

/* A long key list is cut short so the hint after it stays readable. */
const listKeys = (keys: ReadonlyArray<string>) =>
  keys.length > 5 ? `${keys.slice(0, 5).join(", ")} and ${keys.length - 5} more` : keys.join(", ");

const planObjectUploads = Effect.fn("SeedBuckets.planObjectUploads")(function* (
  fs: FileSystem.FileSystem,
  { path, posixPath }: { readonly path: Path.Path; readonly posixPath: Path.Path },
  output: typeof Output.Service,
  workdir: string,
  bucketsConfig: BucketsConfig,
) {
  /* An empty objects_path uploads nothing, so its manifest is ignored. */
  const objectRoots = Object.entries(bucketsConfig).flatMap(([name, bucket]) =>
    bucket.objects_path.length === 0
      ? []
      : [{ name, bucket, root: resolveSupabasePath(path, workdir, bucket.objects_path) }],
  );
  /* Canonical paths, so a symlinked objects_path cannot hide a manifest inside it. */
  const canonicalRoots = yield* Effect.cached(
    Effect.forEach(objectRoots, ({ name, root }) =>
      canonicalPathForContainment(root.absPath).pipe(
        Effect.map((canonicalRoot) => ({ name, canonicalRoot })),
      ),
    ),
  );

  const plannedObjects = new Map<string, ReadonlyArray<SeedObject>>();
  for (const { name, bucket, root } of objectRoots) {
    const metadataPath = bucket.objects_metadata_path;
    if (metadataPath === undefined || metadataPath.length === 0) {
      continue;
    }
    const manifest = resolveSupabasePath(path, workdir, metadataPath);
    /* A symlinked manifest is checked where it sits and where it points: either one inside
       an objects_path would be uploaded as an object. */
    const roots = yield* canonicalRoots;
    const [location, target] = yield* Effect.all([
      canonicalPathForContainment(path.dirname(manifest.absPath)).pipe(
        Effect.map((directory) => path.join(directory, path.basename(manifest.absPath))),
      ),
      canonicalPathForContainment(manifest.absPath),
    ]).pipe(
      Effect.mapError(() =>
        invalidObjectsMetadata(
          name,
          `${manifest.displayPath} cannot be checked against objects_path.`,
        ),
      ),
    );
    const owner = roots.find(
      ({ canonicalRoot }) =>
        isPathContainedInRoot(path, canonicalRoot, location) ||
        isPathContainedInRoot(path, canonicalRoot, target),
    );
    if (owner !== undefined) {
      return yield* invalidObjectsMetadata(
        name,
        `${manifest.displayPath} is inside objects_path for bucket ${owner.name}.`,
      );
    }
    const objects = yield* collectSeedObjects(fs, { path, posixPath }, output, root);
    const metadataByKey = yield* loadObjectsMetadata(
      fs,
      name,
      manifest,
      root.displayPath,
      objects.map((object) => object.key),
    );
    plannedObjects.set(
      name,
      objects.map((object) => ({ ...object, metadata: metadataByKey.get(object.key) })),
    );
  }
  return plannedObjects;
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownEffect(Schema.JsonObject);

/* Metadata travels base64 encoded in one request header, and the local API gateway rejects a
   header line over 8 KB: 6000 bytes of JSON encode to 8000. */
const MAX_METADATA_JSON_BYTES = 6000;

/** Reads and checks an `objects_metadata_path` manifest; failures never quote metadata values. */
const loadObjectsMetadata = Effect.fn("SeedBuckets.loadObjectsMetadata")(function* (
  fs: FileSystem.FileSystem,
  bucket: string,
  { absPath, displayPath }: CollectedFile,
  displayRoot: string,
  keys: ReadonlyArray<string>,
) {
  const unreadable = (error: PlatformError) =>
    invalidObjectsMetadata(
      bucket,
      Predicate.isTagged(error.reason, "NotFound")
        ? `${displayPath} does not exist.`
        : Predicate.isTagged(error.reason, "BadResource")
          ? `${displayPath} is not a file.`
          : `${displayPath} cannot be read.`,
    );
  /* Reading a FIFO blocks until a writer appears, so only regular files are read. */
  const info = yield* fs.stat(absPath).pipe(Effect.mapError(unreadable));
  if (info.type !== "File") {
    return yield* invalidObjectsMetadata(bucket, `${displayPath} is not a file.`);
  }
  const text = yield* fs.readFileString(absPath).pipe(Effect.mapError(unreadable));
  const json = yield* decodeJson(text).pipe(
    Effect.mapError(() => invalidObjectsMetadata(bucket, `${displayPath} is not valid JSON.`)),
  );
  const manifest = yield* decodeJsonObject(json).pipe(
    Effect.mapError(() =>
      invalidObjectsMetadata(bucket, `${displayPath} must contain a JSON object.`),
    ),
  );
  const entries = yield* Effect.validate(Object.entries(manifest), ([key, value]) =>
    decodeJsonObject(value).pipe(
      Effect.map((metadata): readonly [string, Schema.JsonObject] => [key, metadata]),
      Effect.mapError(() => key),
    ),
  ).pipe(
    Effect.mapError((badKeys) =>
      invalidObjectsMetadata(
        bucket,
        `${displayPath} has non-object metadata for keys: ${listKeys(badKeys)}.`,
      ),
    ),
  );
  const known = new Set(keys);
  const unmatched = entries.flatMap(([key]) => (known.has(key) ? [] : [key]));
  if (unmatched.length > 0) {
    const example = keys[0] === undefined ? "" : `, such as ${keys[0]}`;
    return yield* invalidObjectsMetadata(
      bucket,
      `${displayPath} lists keys with no matching file under ${displayRoot}: ${listKeys(unmatched)}. Keys must be exact object paths${example}, with / separators.`,
    );
  }
  const oversized = entries.flatMap(([key, metadata]) =>
    Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_JSON_BYTES ? [key] : [],
  );
  if (oversized.length > 0) {
    return yield* invalidObjectsMetadata(
      bucket,
      `${displayPath} has metadata over ${MAX_METADATA_JSON_BYTES} bytes of JSON for keys: ${listKeys(oversized)}.`,
    );
  }
  return new Map(entries);
});

const collectSeedObjects = (
  fs: FileSystem.FileSystem,
  { path, posixPath }: { readonly path: Path.Path; readonly posixPath: Path.Path },
  output: typeof Output.Service,
  root: CollectedFile,
): Effect.Effect<ReadonlyArray<SeedObject>, PlatformError> =>
  collectFiles(fs, path, output, root.absPath, root.displayPath).pipe(
    Effect.map((files) =>
      files.map((file) => ({
        ...file,
        key: bucketObjectKey({ path, posixPath }, root.displayPath, file.displayPath),
        metadata: undefined,
      })),
    ),
  );

/**
 * Collects uploadable files under `absRoot`, lexically ordered.
 *
 * The root is resolved with a following stat, so a symlinked `objects_path` is followed; a
 * missing/dangling root fails. Nested entries use no-follow detection: symlinks are opened
 * and their target stat'd, uploading only a regular file and skipping dangling symlinks,
 * symlinks-to-directories, and unreadable targets.
 */
const collectFiles = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  output: typeof Output.Service,
  absRoot: string,
  displayRoot: string,
): Effect.Effect<ReadonlyArray<CollectedFile>, PlatformError> =>
  Effect.gen(function* () {
    const info = yield* fs.stat(absRoot);
    if (info.type === "Directory") {
      return yield* collectDir(fs, path, output, absRoot, displayRoot);
    }
    if (info.type === "File") {
      if (osJunkFileNames.has(path.basename(displayRoot))) {
        yield* output.raw(`Skipping OS metadata file: ${displayRoot}\n`, "stderr");
        return [];
      }
      return [{ absPath: absRoot, displayPath: displayRoot }];
    }
    yield* output.raw(`Skipping non-regular file: ${displayRoot}\n`, "stderr");
    return [];
  });

const collectDir = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  output: typeof Output.Service,
  absDir: string,
  displayDir: string,
): Effect.Effect<ReadonlyArray<CollectedFile>, PlatformError> =>
  Effect.gen(function* () {
    const names = [...(yield* fs.readDirectory(absDir))].sort();
    const collected: Array<CollectedFile> = [];
    for (const name of names) {
      const absChild = path.join(absDir, name);
      const displayChild = path.join(displayDir, name);
      if (osJunkFileNames.has(name)) {
        yield* output.raw(`Skipping OS metadata file: ${displayChild}\n`, "stderr");
        continue;
      }
      // `readLink` succeeds only on a symlink; Effect's `stat` always follows symlinks and
      // has no `lstat`.
      const isSymlink = yield* fs.readLink(absChild).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (isSymlink) {
        // Opens the target then stats the handle, so an unreadable target is caught now
        // rather than queued and failing later at upload.
        const targetType = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(absChild, { flag: "r" });
            const targetInfo = yield* handle.stat;
            return targetInfo.type;
          }),
        ).pipe(Effect.orElseSucceed(() => "Unknown" as const));
        if (targetType === "File") {
          collected.push({ absPath: absChild, displayPath: displayChild });
        } else {
          yield* output.raw(`Skipping non-regular file: ${displayChild}\n`, "stderr");
        }
        continue;
      }
      const childInfo = yield* fs.stat(absChild);
      if (childInfo.type === "Directory") {
        collected.push(...(yield* collectDir(fs, path, output, absChild, displayChild)));
      } else if (childInfo.type === "File") {
        collected.push({ absPath: absChild, displayPath: displayChild });
      } else {
        yield* output.raw(`Skipping non-regular file: ${displayChild}\n`, "stderr");
      }
    }
    return collected;
  });
