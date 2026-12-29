import { randomBytes } from "node:crypto";
import { Clock, Effect, FileSystem, Option, Path, Predicate, Redacted } from "effect";
import type { PlatformError } from "effect/PlatformError";
import * as SmolToml from "smol-toml";
import { CliConfigSchema, type CliConfig } from "../../core/lib/cli-config/base.ts";
import {
  encodeCliConfigToJsonDocument,
  encodeCliConfigToTomlDocument,
  type LoadedCliConfig,
  type InternalLoadCliConfigOptions,
  type CliConfigValueSource,
  type SaveCliConfigOptions,
} from "../../core/lib/cli-config/config-document.ts";
import { updateJsonDocument } from "../../shared/config-edit.ts";
import type { ConfigFormat } from "../../shared/config-format.ts";
import {
  type CliConfigRemovedKeyError,
  CliConfigFileConflictError,
  DuplicateRemoteProjectIdError,
  InvalidRemoteProjectIdError,
  CliConfigParseError,
  CliConfigSchemaVersionError,
  CliConfigWriteError,
} from "../../core/lib/errors.ts";
import { cliConfigSchemaKey, isObject } from "../../shared/document-value.ts";
import { interpolateEnvReferencesAgainstSchema } from "../../core/lib/resolve/env.ts";
import { normalizeDeprecatedProviderSignupKeys } from "../../core/lib/cli-config/provider-signup.ts";
import { parseJsonc } from "../../shared/jsonc.ts";
import { findCliProjectPaths } from "./paths.ts";
import {
  rejectRemovedConfigKeys,
  stripRemovedConfigKeys,
} from "../../core/lib/cli-config/removed-config-keys.ts";
import { SUPPORTED_CLI_CONFIG_SCHEMA_VERSION } from "../../shared/schema-metadata.ts";
import {
  readCliConfigSchemaDeclaration,
  SCHEMA_DIRECTIVE_LINE,
  versionOfSchemaRef,
  type CliConfigSchemaDeclaration,
} from "../../shared/schema-version.ts";
import { setOwnProperty } from "../../shared/own-property.ts";
import { loadCliProjectEnvironment } from "./project.ts";
import { validateCliConfig } from "../../core/lib/cli-config/validate-effect.ts";

function configJsonPathWith(path: Path.Path, cwd: string): string {
  return path.join(cwd, "supabase", "config.json");
}

function configTomlPathWith(path: Path.Path, cwd: string): string {
  return path.join(cwd, "supabase", "config.toml");
}

function configJsoncPathWith(path: Path.Path, cwd: string): string {
  return path.join(cwd, "supabase", "config.jsonc");
}

/** Not covered by semver — exported from `@supabase/config/internal` only. Maps a config file path to its document format. */
export function cliConfigFormatForPath(filePath: string): ConfigFormat {
  return filePath.endsWith(".json") || filePath.endsWith(".jsonc") ? "json" : "toml";
}

/**
 * Deep-merges a `[remotes.*]` subtree over the base document: nested objects merge recursively,
 * arrays and scalars replace wholesale. Operates on the raw, pre-decode document so only keys
 * the remote block actually declares override the base — the remote section's schema defaults
 * never leak in.
 */
function mergeRemoteSubtree(
  base: Record<string, unknown>,
  remote: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(remote)) {
    const existing = Object.hasOwn(result, key) ? result[key] : undefined;
    setOwnProperty(
      result,
      key,
      isObject(existing) && isObject(value) ? mergeRemoteSubtree(existing, value) : value,
    );
  }
  return result;
}

/** Whether a remote subtree explicitly declares `db.seed.enabled`. */
function remoteSetsDbSeedEnabled(remote: Record<string, unknown>): boolean {
  const db = remote["db"];
  const seed = isObject(db) ? db["seed"] : undefined;
  return isObject(seed) && "enabled" in seed;
}

/** Forces `db.seed.enabled = false`, immutably. */
function withDbSeedDisabled(document: Record<string, unknown>): Record<string, unknown> {
  const db = isObject(document["db"]) ? document["db"] : {};
  const seed = isObject(db["seed"]) ? db["seed"] : {};
  return { ...document, db: { ...db, seed: { ...seed, enabled: false } } };
}

function collectLeafPaths(value: unknown, prefix: ReadonlyArray<string> = []): Array<string[]> {
  if (!isObject(value)) {
    return [Array.from(prefix)];
  }

  return Object.entries(value).flatMap(([key, child]) => collectLeafPaths(child, [...prefix, key]));
}

function pathKey(path: ReadonlyArray<string>): string {
  return JSON.stringify(path);
}

/**
 * Builds a `project_id -> "[remotes.<name>]"` map across every `[remotes.*]` block, failing on
 * the first duplicate. {@link applyRemoteOverride} only invokes this when `validateRemotes` is
 * set, so it runs even for callers that don't request a specific `projectRef`. A missing
 * `project_id` reads as `""`, so two remotes that both omit it collide on the empty key.
 */
const checkDuplicateRemoteProjectIds = Effect.fnUntraced(function* (
  remotes: Record<string, unknown>,
) {
  const idToName = new Map<string, string>();
  for (const [remoteName, remote] of Object.entries(remotes)) {
    const projectId =
      isObject(remote) && typeof remote["project_id"] === "string" ? remote["project_id"] : "";
    const other = idToName.get(projectId);
    if (other !== undefined) {
      return yield* new DuplicateRemoteProjectIdError({
        message: `duplicate project_id for [remotes.${remoteName}] and ${other}`,
      });
    }
    idToName.set(projectId, `[remotes.${remoteName}]`);
  }
});

/**
 * Extracts `project_id` for every `[remotes.<name>]` block, in document order, reading a
 * missing field as `""`. Returns `[]` for anything that isn't a `remotes` table.
 */
export function remoteProjectIdEntries(
  remotes: unknown,
): ReadonlyArray<{ readonly name: string; readonly projectId: string }> {
  if (!isObject(remotes)) {
    return [];
  }
  return Object.entries(remotes).map(([name, remote]) => ({
    name,
    projectId:
      isObject(remote) && typeof remote["project_id"] === "string" ? remote["project_id"] : "",
  }));
}

/**
 * The name of the `[remotes.<name>]` block whose `project_id` equals `projectRef`, or
 * `undefined` when none matches (including when `projectRef` itself is `undefined`). Matches
 * against the raw, pre-`env()` literal — callers must pass `LoadedCliConfig.rawDocument`'s
 * `remotes`, never `LoadedCliConfig.document`, so a `project_id = "env(REF)"` that resolves to
 * `REF` doesn't match a caller-supplied, already-resolved `REF`.
 */
export function remoteNameForProjectRef(
  remotes: unknown,
  projectRef: string | undefined,
): string | undefined {
  if (projectRef === undefined) {
    return undefined;
  }
  return remoteProjectIdEntries(remotes).find((entry) => entry.projectId === projectRef)?.name;
}

/** Valid project ref format: exactly 20 lowercase ASCII letters. */
const REMOTE_PROJECT_ID_PATTERN = /^[a-z]{20}$/;

/**
 * Rejects the first `[remotes.*]` block whose `project_id` is not a valid project ref, across
 * every remote regardless of selection. Unlike {@link checkDuplicateRemoteProjectIds}, this must
 * see the already-interpolated `project_id`: a `project_id = "env(REF)"` that resolves to a
 * valid ref passes here even though the raw literal doesn't match the pattern.
 */
const checkRemoteProjectIdFormat = Effect.fnUntraced(function* (remotes: Record<string, unknown>) {
  for (const [remoteName, remote] of Object.entries(remotes)) {
    const projectId =
      isObject(remote) && typeof remote["project_id"] === "string" ? remote["project_id"] : "";
    if (!REMOTE_PROJECT_ID_PATTERN.test(projectId)) {
      return yield* new InvalidRemoteProjectIdError({
        message: `Invalid config for remotes.${remoteName}.project_id. Must be like: abcdefghijklmnopqrst`,
      });
    }
  }
});

/**
 * Applies the `[remotes.<name>]` override whose `project_id` matches `projectRef` to
 * `rawDocument`, matching against the raw, pre-`env()` literal so an unresolved `env(...)`
 * reference is matched by its literal form, not its resolved value. Returns the merged, still
 * pre-interpolation document (`remotes` stripped) and the matched name; an absent or unmatched
 * `projectRef` returns the base document verbatim.
 */
const applyRemoteOverride = Effect.fnUntraced(function* (
  rawDocument: Record<string, unknown>,
  interpolatedRemotes: Record<string, unknown> | undefined,
  projectRef: string | undefined,
  validateRemotes: boolean,
  selectRemote?: (remotes: Record<string, unknown>) => string | undefined,
) {
  const remotes = rawDocument["remotes"];
  if (!isObject(remotes)) {
    return {
      document: rawDocument,
      appliedRemote: undefined as string | undefined,
      remoteLeafPaths: [],
    };
  }
  if (validateRemotes) {
    yield* checkDuplicateRemoteProjectIds(remotes);
    yield* checkRemoteProjectIdFormat(interpolatedRemotes ?? remotes);
  }
  const selected = selectRemote?.(remotes);
  const name =
    selectRemote === undefined
      ? remoteNameForProjectRef(remotes, projectRef)
      : selected !== undefined && Object.hasOwn(remotes, selected)
        ? selected
        : undefined;
  if (name === undefined) {
    return {
      document: rawDocument,
      appliedRemote: undefined as string | undefined,
      remoteLeafPaths: [],
    };
  }
  const remoteSubtree = remotes[name];
  const remoteLeafPaths = collectLeafPaths(remoteSubtree);
  let merged = isObject(remoteSubtree)
    ? mergeRemoteSubtree(rawDocument, remoteSubtree)
    : { ...rawDocument };
  if (!(isObject(remoteSubtree) && remoteSetsDbSeedEnabled(remoteSubtree))) {
    merged = withDbSeedDisabled(merged);
  }
  delete merged["remotes"];
  return { document: merged, appliedRemote: name, remoteLeafPaths };
});

export function parseCliConfigDocument(content: string, format: ConfigFormat): unknown {
  return format === "json" ? parseJsonc(content) : SmolToml.parse(content);
}

/**
 * Wraps every `edge_runtime.secrets` value in `Redacted` before it's attached to
 * `CliConfigParseError.document`, so an uncaught parse error can't leak a resolved secret into
 * a log or trace. Callers must unwrap via `Redacted.value` before re-decoding.
 */
function redactEdgeRuntimeSecrets(edgeRuntime: unknown): unknown {
  if (!isObject(edgeRuntime) || !("secrets" in edgeRuntime)) {
    return edgeRuntime;
  }
  if (!isObject(edgeRuntime.secrets)) {
    // A malformed `secrets` field (e.g. a TOML array instead of a table) still carries a
    // secret in its structure, so wrap it as one unit. Guarded by `"secrets" in edgeRuntime` so
    // a document that legitimately omits `secrets` doesn't gain a spurious `Redacted` field.
    return {
      ...edgeRuntime,
      secrets: Redacted.make(edgeRuntime.secrets, { label: "edge_runtime.secrets" }),
    };
  }
  return {
    ...edgeRuntime,
    // Wraps the whole entry, not just string values: a malformed entry (e.g. a TOML array)
    // still carries a secret in its structure, and `Redacted.make` accepts any value.
    secrets: Object.fromEntries(
      Object.entries(edgeRuntime.secrets).map(([name, value]) => [
        name,
        Redacted.make(value, { label: `edge_runtime.secrets.${name}` }),
      ]),
    ),
  };
}

function getSchemaRef(document: unknown): string | undefined {
  if (!isObject(document)) {
    return undefined;
  }

  const schemaRef = document[cliConfigSchemaKey];
  return typeof schemaRef === "string" ? schemaRef : undefined;
}

function parseCliConfig(
  document: unknown,
  format: ConfigFormat,
  path: string,
  appliedRemote: string | undefined,
): Effect.Effect<CliConfig, CliConfigParseError> {
  return validateCliConfig(document).pipe(
    Effect.mapError(
      (cause) =>
        new CliConfigParseError({
          path,
          format,
          cause,
          document: isObject(document)
            ? { edge_runtime: redactEdgeRuntimeSecrets(document.edge_runtime) }
            : undefined,
          appliedRemote,
        }),
    ),
  );
}

export interface DecodeCliConfigDocumentForValidationEffectOptions {
  /**
   * The config file path `document` would be written to (or was read from); used only to locate
   * the project's `.env`/`.env.local` files and to attach to a decode failure's
   * `CliConfigParseError.path`/`.format`. Never read or written itself.
   */
  readonly path: string;
  readonly format: ConfigFormat;
  readonly cliCompat?: boolean;
  /**
   * When set, merges the `[remotes.<remoteName>]` block over the root before decoding, so it's
   * checked against the root's full business rules instead of the relaxed treatment an
   * unselected remote block gets. A name matching no block under `document.remotes` is a no-op.
   */
  readonly remoteName?: string;
}

/**
 * Merges the `[remotes.<remoteName>]` block of `document`'s own `remotes` map over `document`
 * itself, using the same merge {@link applyRemoteOverride} runs for a matched remote — except
 * the caller already knows which remote it wants. Returns `document` unchanged, with
 * `appliedRemote: undefined`, when `remoteName` is omitted or unmatched.
 */
function mergeSelectedRemoteForValidation(
  document: Record<string, unknown>,
  remoteName: string | undefined,
): { readonly document: Record<string, unknown>; readonly appliedRemote: string | undefined } {
  const remotes = document["remotes"];
  if (remoteName === undefined || !isObject(remotes) || !Object.hasOwn(remotes, remoteName)) {
    return { document, appliedRemote: undefined };
  }
  const remoteSubtree = remotes[remoteName];
  let merged = isObject(remoteSubtree)
    ? mergeRemoteSubtree(document, remoteSubtree)
    : { ...document };
  if (!(isObject(remoteSubtree) && remoteSetsDbSeedEnabled(remoteSubtree))) {
    merged = withDbSeedDisabled(merged);
  }
  delete merged["remotes"];
  return { document: merged, appliedRemote: remoteName };
}

/**
 * Decodes `document` — a full, raw `CliConfig` document shape, `remotes` intact — through the
 * same env-resolution + `[remotes.*]`-merge + schema-decode pipeline {@link loadCliConfigFile}
 * runs, without touching the filesystem for a raw parse. `env(VAR)` references resolve against
 * `.env`/`.env.local` under `options.path`'s project directory. `options.remoteName` lets a
 * caller validate the document as it would decode with one `[remotes.*]` block selected.
 */
export const decodeCliConfigDocumentForValidationEffect = Effect.fn(
  "CliConfig.decodeForValidation",
)(function* (
  document: Record<string, unknown>,
  options: DecodeCliConfigDocumentForValidationEffectOptions,
) {
  const path = yield* Path.Path;
  const projectRoot = path.dirname(path.dirname(options.path));
  const cliProjectEnv = yield* loadCliProjectEnvironment({
    cwd: projectRoot,
    baseEnv: process.env,
  });
  const cliCompat = options.cliCompat ?? false;

  const withoutTolerated = yield* rejectRemovedConfigKeys(document, options.path, options.format);
  const { document: documentForDecode, appliedRemote } = mergeSelectedRemoteForValidation(
    withoutTolerated,
    options.remoteName,
  );

  const interpolated = interpolateEnvReferencesAgainstSchema(
    documentForDecode,
    cliProjectEnv?.values ?? {},
    CliConfigSchema,
    { cliCompat },
  );
  return yield* parseCliConfig(interpolated, options.format, options.path, appliedRemote);
});

export const configJsonPath = Effect.fnUntraced(function* (cwd: string) {
  const path = yield* Path.Path;
  const project = yield* findCliProjectPaths(cwd);
  return configJsonPathWith(path, project?.projectRoot ?? cwd);
});

export const configTomlPath = Effect.fnUntraced(function* (cwd: string) {
  const path = yield* Path.Path;
  const project = yield* findCliProjectPaths(cwd);
  return configTomlPathWith(path, project?.projectRoot ?? cwd);
});

const failIfSchemaTooNew = Effect.fnUntraced(function* (
  filePath: string,
  format: ConfigFormat,
  declaration: CliConfigSchemaDeclaration | undefined,
) {
  if (
    declaration?.version !== undefined &&
    declaration.version > BigInt(SUPPORTED_CLI_CONFIG_SCHEMA_VERSION)
  ) {
    return yield* new CliConfigSchemaVersionError({
      path: filePath,
      format,
      schemaRef: declaration.ref,
      declaredVersion: declaration.version.toString(),
      supportedVersion: SUPPORTED_CLI_CONFIG_SCHEMA_VERSION,
    });
  }
});

const readCliConfigDocumentFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const format = cliConfigFormatForPath(filePath);
  const content = yield* fs.readFileString(filePath);
  yield* failIfSchemaTooNew(
    filePath,
    format,
    readCliConfigSchemaDeclaration(content, format, undefined),
  );
  const document = yield* Effect.try({
    try: () => parseCliConfigDocument(content, format),
    catch: (cause) => new CliConfigParseError({ path: filePath, format, cause }),
  });
  const schemaDeclaration = readCliConfigSchemaDeclaration(content, format, document);
  yield* failIfSchemaTooNew(filePath, format, schemaDeclaration);
  return { format, content, document, schemaDeclaration } as const;
});

const readAndNormalizeCliConfigFile = Effect.fnUntraced(function* (
  filePath: string,
  tolerateRemovedKeys = false,
) {
  const { format, content, document, schemaDeclaration } =
    yield* readCliConfigDocumentFile(filePath);
  const removal =
    isObject(document) && tolerateRemovedKeys ? stripRemovedConfigKeys(document) : undefined;
  const withoutRemoved = removal
    ? removal.document
    : isObject(document)
      ? yield* rejectRemovedConfigKeys(document, filePath, format)
      : document;
  const { document: normalized, deprecatedPaths } =
    normalizeDeprecatedProviderSignupKeys(withoutRemoved);
  return {
    format,
    content,
    document,
    schemaDeclaration,
    normalized,
    deprecatedPaths,
    removedKeys: removal?.removedKeys ?? [],
  } as const;
});

/**
 * Not covered by semver — exported from `@supabase/config/internal` only. The output of the
 * parse + merge stage: the raw document with the selected `[remotes.*]` block merged in, still
 * pre-`env()`-interpolation and pre-decode.
 */
export interface MergedCliConfigDocument {
  readonly path: string;
  readonly format: ConfigFormat;
  readonly rawText: string;
  readonly schemaRef: string | undefined;
  readonly ignoredPaths: ReadonlyArray<string>;
  /** Dotted paths of keys written with a deprecated spelling, e.g. `auth.email.enable_signup`. */
  readonly deprecatedPaths: ReadonlyArray<string>;
  /** The document as parsed, before any `[remotes.*]` merge. */
  readonly rawDocument: Record<string, unknown> | undefined;
  /** The merged document; `remotes` is stripped when a block matched. */
  readonly document: unknown;
  readonly appliedRemote: string | undefined;
  readonly remoteLeafPaths: ReadonlyArray<ReadonlyArray<string>>;
  /** Present when the producing stage already interpolated the `remotes` table. */
  readonly interpolatedRemotes?: Record<string, unknown>;
}

/**
 * Not covered by semver — exported from `@supabase/config/internal` only.
 */
export interface ParseMergeCliConfigOptions {
  /** Picks the `[remotes.<name>]` block to merge from the raw `remotes` table. */
  readonly selectRemote: (remotes: Record<string, unknown>) => string | undefined;
  /**
   * Run the duplicate and format checks on every `[remotes.*]` `project_id`, as `loadCliConfig`
   * does with `cliCompat`. They read the literal values, so a caller that resolves
   * `project_id` another way, such as an env override, leaves this off and validates itself.
   */
  readonly validateRemotes?: boolean;
}

const mergeRemoteForLoad = (
  normalized: unknown,
  interpolatedRemotes: Record<string, unknown> | undefined,
  projectRef: string | undefined,
  validateRemotes: boolean,
  selectRemote?: (remotes: Record<string, unknown>) => string | undefined,
): Effect.Effect<
  {
    readonly document: unknown;
    readonly appliedRemote: string | undefined;
    readonly remoteLeafPaths: ReadonlyArray<string[]>;
  },
  DuplicateRemoteProjectIdError | InvalidRemoteProjectIdError
> =>
  isObject(normalized)
    ? applyRemoteOverride(
        normalized,
        interpolatedRemotes,
        projectRef,
        validateRemotes,
        selectRemote,
      )
    : Effect.succeed({ document: normalized, appliedRemote: undefined, remoteLeafPaths: [] });

/**
 * Not covered by semver — exported from `@supabase/config/internal` only. Stage two of the
 * pipeline: interpolates `env()` references against `options.envValues`, then decodes +
 * validates. `options.document` replaces the merged document, so a caller can decode a document
 * it has overlaid with effective values.
 */
export interface DecodeMergedCliConfigOptions {
  readonly envValues: Readonly<Record<string, string>>;
  readonly cliCompat?: boolean;
  readonly document?: Record<string, unknown>;
  /** Paths whose values are already resolved: the decode keeps them verbatim instead of expanding `env()` again. */
  readonly resolvedPaths?: ReadonlyArray<ReadonlyArray<string>>;
}

export const decodeMergedCliConfig = Effect.fn("CliConfig.decodeMerged")(function* (
  merged: MergedCliConfigDocument,
  options: DecodeMergedCliConfigOptions,
) {
  const cliCompat = options.cliCompat ?? false;
  const resolvedPathKeys = new Set((options.resolvedPaths ?? []).map(pathKey));
  const interpolateDocument = (
    document: unknown,
    onResolvedEnv?: (path: ReadonlyArray<string>, envNames: ReadonlyArray<string>) => void,
    skip?: (path: ReadonlyArray<string>) => boolean,
  ): unknown =>
    interpolateEnvReferencesAgainstSchema(document, options.envValues, CliConfigSchema, {
      cliCompat,
      onResolvedEnv,
      skip,
    });

  let interpolatedRemotes = merged.interpolatedRemotes;
  if (interpolatedRemotes === undefined) {
    const interpolated = interpolateDocument(merged.rawDocument);
    interpolatedRemotes =
      isObject(interpolated) && isObject(interpolated["remotes"])
        ? interpolated["remotes"]
        : undefined;
  }

  // The merge ran on the raw document, so any `env(...)` reference in the winning
  // remote's subtree (or elsewhere in the base) still needs resolving before decode. When no
  // remote matched this redundantly recomputes the substitutions the legacy caller already did,
  // but correctness on the match+`env()` path matters more than avoiding that.
  const resolvedEnvironmentPaths: Array<string[]> = [];
  const resolvedEnvironmentNames = new Map<string, ReadonlyArray<string>>();
  const documentToDecode: unknown = isObject(merged.document)
    ? (options.document ?? merged.document)
    : merged.document;
  const documentForDecode = isObject(documentToDecode)
    ? interpolateDocument(
        documentToDecode,
        (path, envNames) => {
          resolvedEnvironmentPaths.push(Array.from(path));
          resolvedEnvironmentNames.set(pathKey(Array.from(path)), envNames);
        },
        (path) => resolvedPathKeys.has(pathKey(path)),
      )
    : documentToDecode;

  const config = yield* parseCliConfig(
    documentForDecode,
    merged.format,
    merged.path,
    merged.appliedRemote,
  );

  const localPathKeys = new Set(collectLeafPaths(merged.rawDocument).map(pathKey));
  const remotePathKeys = new Set(merged.remoteLeafPaths.map(pathKey));
  const environmentPathKeys = new Set(resolvedEnvironmentPaths.map(pathKey));
  const valueOrigins = isObject(documentForDecode)
    ? collectLeafPaths(documentForDecode).flatMap((path) => {
        const key = pathKey(path);
        const source: CliConfigValueSource | undefined = environmentPathKeys.has(key)
          ? "environment"
          : remotePathKeys.has(key)
            ? "remote"
            : localPathKeys.has(key)
              ? "local"
              : undefined;
        if (source === undefined) {
          return [];
        }
        const envVariables =
          source === "environment" ? resolvedEnvironmentNames.get(key) : undefined;
        return [{ path, source, ...(envVariables === undefined ? {} : { envVariables }) }];
      })
    : [];

  return {
    path: merged.path,
    format: merged.format,
    config,
    schemaRef: merged.schemaRef,
    ignoredPaths: merged.ignoredPaths,
    deprecatedPaths: merged.deprecatedPaths,
    rawText: merged.rawText,
    document: isObject(documentForDecode) ? documentForDecode : undefined,
    rawDocument: merged.rawDocument,
    interpolatedRemotes,
    appliedRemote: merged.appliedRemote,
    valueOrigins,
  } satisfies LoadedCliConfig;
});

export const loadCliConfigFile = Effect.fn("CliConfig.loadFile")(function* (
  filePath: string,
  options?: InternalLoadCliConfigOptions,
) {
  const path = yield* Path.Path;
  const { format, content, document, normalized, deprecatedPaths } =
    yield* readAndNormalizeCliConfigFile(filePath);

  // Substitute `env(VAR)` references against `.env`/`.env.local`/ambient env before schema
  // decode, since a numeric/boolean field would otherwise crash the strict decoder on a string.
  // The config file lives two directories under the project root `loadCliProjectEnvironment` expects.
  const projectRoot = path.dirname(path.dirname(filePath));
  const cliProjectEnv =
    options?.cliProjectEnv ??
    (yield* loadCliProjectEnvironment({
      cwd: projectRoot,
      baseEnv: process.env,
      search: options?.search,
    }));
  const cliCompat = options?.cliCompat ?? false;
  const envValues = cliProjectEnv?.values ?? {};

  // Interpolated once here purely to give `applyRemoteOverride`'s format check (not its
  // match/merge) the resolved `remotes.*.project_id`.
  const interpolatedForValidation = interpolateEnvReferencesAgainstSchema(
    normalized,
    envValues,
    CliConfigSchema,
    { cliCompat },
  );
  const interpolatedRemotes =
    isObject(interpolatedForValidation) && isObject(interpolatedForValidation["remotes"])
      ? interpolatedForValidation["remotes"]
      : undefined;

  // Merge the matching `[remotes.*]` override over the raw, pre-`env()` document (see
  // `applyRemoteOverride`). The match/merge always runs; the duplicate-`project_id`/format
  // checks only run when `cliCompat` is set.
  const resolved = yield* mergeRemoteForLoad(
    normalized,
    interpolatedRemotes,
    options?.projectRef,
    cliCompat,
  );

  return yield* decodeMergedCliConfig(
    {
      path: filePath,
      format,
      rawText: content,
      schemaRef: getSchemaRef(document),
      ignoredPaths: [],
      deprecatedPaths,
      rawDocument: isObject(normalized) ? normalized : undefined,
      document: resolved.document,
      appliedRemote: resolved.appliedRemote,
      remoteLeafPaths: resolved.remoteLeafPaths,
      ...(interpolatedRemotes === undefined ? {} : { interpolatedRemotes }),
    },
    { envValues, cliCompat },
  );
});

const locateCliConfigFile = Effect.fnUntraced(function* (
  cwd: string,
  options: { readonly search?: boolean; readonly tomlOnly?: boolean } | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* findCliProjectPaths(cwd, { search: options?.search });

  if (project === null) {
    return null;
  }

  const jsonPath = path.join(project.supabaseDir, "config.json");
  const jsoncPath = path.join(project.supabaseDir, "config.jsonc");
  const tomlPath = path.join(project.supabaseDir, "config.toml");
  const tomlExists = yield* fs.exists(tomlPath);

  if (!options?.tomlOnly) {
    const jsonExists = yield* fs.exists(jsonPath);
    const jsoncExists = yield* fs.exists(jsoncPath);

    if (jsonExists && jsoncExists) {
      return yield* new CliConfigFileConflictError({ paths: [jsonPath, jsoncPath] });
    }

    if (jsonExists || jsoncExists) {
      return {
        filePath: jsonExists ? jsonPath : jsoncPath,
        ignoredPaths: tomlExists ? [tomlPath] : [],
      };
    }
  }

  if (tomlExists) {
    return { filePath: tomlPath, ignoredPaths: [] };
  }

  return null;
});

export const loadCliConfig = Effect.fn("CliConfig.load")(function* (
  cwd: string,
  options?: InternalLoadCliConfigOptions,
) {
  const located = yield* locateCliConfigFile(cwd, options);

  if (located === null) {
    return null;
  }

  const loaded = yield* loadCliConfigFile(located.filePath, options);
  return { ...loaded, ignoredPaths: located.ignoredPaths } satisfies LoadedCliConfig;
});

/**
 * Not covered by semver — exported from `@supabase/config/internal` only. The output of the parse
 * half of stage one: the config file read and checked for removed keys, before any `[remotes.*]`
 * merge.
 */
export interface ParsedCliConfigDocument {
  readonly path: string;
  readonly format: ConfigFormat;
  readonly rawText: string;
  readonly schemaRef: string | undefined;
  readonly schemaDeclaration: CliConfigSchemaDeclaration | undefined;
  readonly ignoredPaths: ReadonlyArray<string>;
  readonly deprecatedPaths: ReadonlyArray<string>;
  readonly rawDocument: Record<string, unknown> | undefined;
  readonly normalized: unknown;
  /** The removed keys deleted from `normalized` under `tolerateRemovedKeys`; empty otherwise. */
  readonly removedKeys: ReadonlyArray<CliConfigRemovedKeyError["removedKeys"][number]>;
}

/**
 * Not covered by semver — exported from `@supabase/config/internal` only. Discovers and parses the
 * config file without merging a remote, so a caller can inspect the document before choosing one.
 * Returns `null` when no config file exists.
 */
export const parseCliConfigDocumentFile = Effect.fn("CliConfig.parseDocument")(function* (
  cwd: string,
  options?: {
    readonly search?: boolean;
    readonly tomlOnly?: boolean;
    /** Deletes removed keys and reports them in `removedKeys` instead of failing. */
    readonly tolerateRemovedKeys?: boolean;
  },
) {
  const located = yield* locateCliConfigFile(cwd, options);

  if (located === null) {
    return null;
  }

  const { format, content, document, schemaDeclaration, normalized, deprecatedPaths, removedKeys } =
    yield* readAndNormalizeCliConfigFile(located.filePath, options?.tolerateRemovedKeys);

  return {
    path: located.filePath,
    format,
    rawText: content,
    schemaRef: getSchemaRef(document),
    schemaDeclaration,
    ignoredPaths: located.ignoredPaths,
    deprecatedPaths,
    rawDocument: isObject(normalized) ? normalized : undefined,
    normalized,
    removedKeys,
  } satisfies ParsedCliConfigDocument;
});

/**
 * Not covered by semver — exported from `@supabase/config/internal` only. The merge half of stage
 * one: merges the `[remotes.*]` block chosen by `options.selectRemote` over a parsed document.
 */
export const mergeParsedCliConfig = Effect.fn("CliConfig.mergeParsed")(function* (
  parsed: ParsedCliConfigDocument,
  options: Pick<ParseMergeCliConfigOptions, "selectRemote" | "validateRemotes">,
) {
  const resolved = yield* mergeRemoteForLoad(
    parsed.normalized,
    undefined,
    undefined,
    options.validateRemotes ?? false,
    options.selectRemote,
  );

  return {
    path: parsed.path,
    format: parsed.format,
    rawText: parsed.rawText,
    schemaRef: parsed.schemaRef,
    ignoredPaths: parsed.ignoredPaths,
    deprecatedPaths: parsed.deprecatedPaths,
    rawDocument: parsed.rawDocument,
    document: resolved.document,
    appliedRemote: resolved.appliedRemote,
    remoteLeafPaths: resolved.remoteLeafPaths,
  } satisfies MergedCliConfigDocument;
});

const resolveSaveTarget = Effect.fnUntraced(function* (
  cwd: string,
  format: ConfigFormat | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const jsonPath = configJsonPathWith(path, cwd);
  const jsoncPath = configJsoncPathWith(path, cwd);
  const tomlPath = configTomlPathWith(path, cwd);
  const jsonExists = yield* fs.exists(jsonPath);
  const jsoncExists = yield* fs.exists(jsoncPath);

  if (jsonExists && jsoncExists) {
    return yield* new CliConfigFileConflictError({ paths: [jsonPath, jsoncPath] });
  }

  const resolved =
    format ??
    (jsonExists || jsoncExists || !(yield* fs.exists(tomlPath)) ? ("json" as const) : "toml");
  const filePath = resolved === "toml" ? tomlPath : jsoncExists ? jsoncPath : jsonPath;

  return { format: resolved, filePath, allPaths: [jsonPath, jsoncPath, tomlPath] } as const;
});

const DEFAULT_CLI_CONFIG_FILE_MODE = 0o644;

const writeFileAtomic = Effect.fnUntraced(function* (filePath: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const tmpPath = `${filePath}.tmp.${now}.${randomBytes(3).toString("hex")}`;

  yield* Effect.gen(function* () {
    const mode = yield* fs.stat(filePath).pipe(
      Effect.map((info) => info.mode & 0o7777),
      Effect.catchTag("PlatformError", (error) =>
        Predicate.isTagged(error.reason, "NotFound")
          ? Effect.succeed(DEFAULT_CLI_CONFIG_FILE_MODE)
          : Effect.fail(error),
      ),
    );
    yield* fs.writeFileString(tmpPath, content, { mode });
    yield* fs.rename(tmpPath, filePath);
  }).pipe(Effect.ensuring(fs.remove(tmpPath).pipe(Effect.ignore)));
});

/** Reads `$schema` from the existing file without decoding it, so a legacy document can be overwritten. */
const readExistingSchemaRef = Effect.fnUntraced(function* (cwd: string) {
  const located = yield* locateCliConfigFile(cwd, undefined);
  if (located === null) {
    return undefined;
  }
  const { document } = yield* readCliConfigDocumentFile(located.filePath);
  return getSchemaRef(document);
});

/** Fails when any existing config file, including a shadowed sibling the save removes, declares a
 * newer schema; a file that does not parse can still be overwritten. */
const rejectNewerExistingSchema = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  for (const filePath of paths) {
    if (!(yield* fs.exists(filePath))) {
      continue;
    }
    const format = cliConfigFormatForPath(filePath);
    const content = yield* fs.readFileString(filePath);
    const document = yield* Effect.try(() => parseCliConfigDocument(content, format)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    yield* failIfSchemaTooNew(
      filePath,
      format,
      readCliConfigSchemaDeclaration(content, format, document),
    );
  }
});

/** Saves `config`; an existing JSON/JSONC file is edited in place so comments survive, and a TOML
 * file keeps its `#:schema` directive. */
export const saveCliConfig = Effect.fn("CliConfig.save")(function* (options: SaveCliConfigOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* findCliProjectPaths(options.cwd);
  const baseCwd = project?.projectRoot ?? options.cwd;
  const { format, filePath, allPaths } = yield* resolveSaveTarget(baseCwd, options.format);
  if (project !== null) {
    yield* rejectNewerExistingSchema(allPaths);
  }
  const existingSchemaRef =
    options.schemaRef !== undefined || project === null
      ? undefined
      : yield* readExistingSchemaRef(baseCwd);
  const schemaRef = options.schemaRef ?? existingSchemaRef;
  if (schemaRef !== undefined) {
    yield* failIfSchemaTooNew(filePath, cliConfigFormatForPath(filePath), {
      ref: schemaRef,
      version: versionOfSchemaRef(schemaRef),
    });
  }
  let content =
    format === "json"
      ? encodeCliConfigToJsonDocument(options.config, schemaRef)
      : encodeCliConfigToTomlDocument(options.config, schemaRef);
  const existingText = (yield* fs.exists(filePath))
    ? yield* fs.readFileString(filePath).pipe(Effect.option)
    : Option.none<string>();
  if (Option.isSome(existingText)) {
    if (format === "json") {
      content = updateJsonDocument(existingText.value, parseJsonc(content)) ?? content;
    } else {
      const directive = SCHEMA_DIRECTIVE_LINE.exec(existingText.value)?.[0];
      if (directive !== undefined && !content.startsWith("#:schema")) {
        content = `${directive}\n${content}`;
      }
    }
  }

  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* writeFileAtomic(filePath, content);
  for (const otherPath of allPaths) {
    if (otherPath !== filePath && (yield* fs.exists(otherPath))) {
      yield* fs.remove(otherPath);
    }
  }

  return {
    path: filePath,
    format,
    config: options.config,
    schemaRef,
    ignoredPaths: [],
    deprecatedPaths: [],
  } satisfies LoadedCliConfig;
});

const succeedUnlessExists = (error: PlatformError) =>
  Predicate.isTagged(error.reason, "AlreadyExists") ? Effect.succeed(false) : Effect.fail(error);

/** Publishes a new file with exactly `mode`, never replacing an existing one: `false` means the
 * target already existed and was left untouched. Where hard links are unsupported, it falls back
 * to an exclusive create, which readers can observe mid-write. */
export const createCliConfigDocumentText = Effect.fn("CliConfig.createDocument")(function* (
  filePath: string,
  content: string,
  mode: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const tmpPath = `${filePath}.tmp.${now}.${randomBytes(3).toString("hex")}`;

  const createExclusive = Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filePath, { flag: "wx", mode });
      yield* Effect.gen(function* () {
        yield* fs.chmod(filePath, mode);
        yield* file.writeAll(new TextEncoder().encode(content));
      }).pipe(Effect.onError(() => fs.remove(filePath).pipe(Effect.ignore)));
      return true;
    }),
  ).pipe(Effect.catchTag("PlatformError", succeedUnlessExists));

  const created = yield* Effect.gen(function* () {
    yield* fs.writeFileString(tmpPath, content, { mode });
    yield* fs.chmod(tmpPath, mode);
    return yield* fs.link(tmpPath, filePath).pipe(
      Effect.as(true),
      Effect.catchTag("PlatformError", (error) =>
        Predicate.isTagged(error.reason, "AlreadyExists") ? Effect.succeed(false) : createExclusive,
      ),
    );
  }).pipe(
    Effect.ensuring(fs.remove(tmpPath).pipe(Effect.ignore)),
    Effect.catchTag("PlatformError", (cause) =>
      Effect.fail(
        new CliConfigWriteError({
          path: filePath,
          cause,
          message: `Failed to write ${filePath}: ${cause.message}`,
        }),
      ),
    ),
  );
  yield* Effect.annotateCurrentSpan("config.created", created);
  return created;
});

/** Atomically replaces text while applying the target mode at creation to protect sensitive files. */
export const writeCliConfigDocumentText = Effect.fn("CliConfig.writeDocument")(function* (
  filePath: string,
  content: string,
) {
  yield* writeFileAtomic(filePath, content).pipe(
    Effect.catchTag("PlatformError", (cause) =>
      Effect.fail(
        new CliConfigWriteError({
          path: filePath,
          cause,
          message: `Failed to write ${filePath}: ${cause.message}`,
        }),
      ),
    ),
  );
});
