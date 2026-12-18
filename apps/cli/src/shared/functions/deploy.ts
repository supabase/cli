import { configDisplayPath } from "../../command-internal/config-advice.ts";
import { scratchDir } from "../../command-internal/scratch-paths.ts";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { URL } from "node:url";
import {
  FunctionResponse_Output,
  operationDefinitions,
  SupabaseApiInputError,
  type ApiClient,
} from "@supabase/api/effect";
import {
  inferFunctionsManifest,
  type ResolvedFunctionConfig as ManifestFunctionConfig,
} from "@supabase/config/effect/io";
import { cliConfigFormatForPath, parseJsonc } from "@supabase/config/internal";
import {
  Cause,
  Config,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Ref,
  Schedule,
  Schema,
} from "effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientError from "effect/http/HttpClientError";
import { bitbucketCloneDir } from "../../command-internal/bitbucket-pipeline.ts";
import { requireHostedMutationConsent } from "../../command-internal/hosted-consent/hosted-consent.ts";
import { markPlanGateLink, planGateFromResponse } from "../../command-internal/http-errors.ts";
import { Output } from "../output/output.service.ts";
import { supabaseEnvStringWithProjectFallback } from "../../command-internal/supabase-env.ts";
import { findGitRootPath } from "../git/git-root.ts";
import {
  mutuallyExclusiveFlagsMessage,
  explicitBooleanLongFlag,
  hasExplicitLongFlag,
  lastExplicitLongFlagValue,
} from "../cli/flag-groups.ts";
import {
  edgeRuntimeImage,
  FUNCTIONS_DEPLOY_BUNDLER_MUTEX_GROUP,
  invalidFunctionSlugDetail,
  validateFunctionSlugMessage,
} from "./functions.shared.ts";
import { slimImagesEnabled } from "../services/slim-images.ts";
import {
  ConflictingFunctionDeployFlagsError,
  FunctionDeployError,
  FunctionImportMapSyntaxError,
  FunctionImportNotDirectoryError,
  FunctionsDeployFailedError,
  InvalidFunctionDeploySlugError,
  NoFunctionsToDeployError,
} from "./deploy.errors.ts";
import {
  buildFunctionsDockerRunArgs,
  edgeRuntimeCacheVolume,
  ensureDockerNamedVolume,
  ensureDockerNetwork,
  isDockerRunning,
  nativePlatformFailure,
  resolveDockerNetworkMode,
  resolveEdgeRuntimeVersion,
  resolveFunctionsDockerImage,
  runChildProcess,
  toDockerPath,
  toSlash,
} from "./functions-docker.ts";
import { loadFunctionsCliConfig, type FunctionsLocalConfigLoader } from "./functions-config.ts";
import { FunctionsApiStatusError, FunctionsApiTransportError } from "./functions-api.errors.ts";
import { ambientEnvironment } from "../config/cli-config-provider.layer.ts";

const COMPRESSED_ESZIP_MAGIC = "EZBR";
const DEPLOY_RATE_LIMIT_MAX_RETRIES = 8;
const SUPABASE_FUNCTIONS_DIR = "supabase/functions";
const IMPORT_MAP_GUIDE_URL = "https://supabase.com/docs/guides/functions/import-maps";
const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:\//;
const importPathPattern =
  /(?:import|export)\s+(?:type\s+)?(?:{[^{}]+}|.*?)\s*(?:from)?\s*['"](.*?)['"]|import\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')\s*[,)]/gi;

export function shouldChmodBundleOutputDirectory(platform: NodeJS.Platform) {
  return platform !== "win32";
}

interface FunctionsDeployFlags {
  readonly functionNames: ReadonlyArray<string>;
  readonly noVerifyJwt: boolean;
  readonly useApi: boolean;
  readonly importMap: Option.Option<string>;
  readonly prune: boolean;
  readonly jobs: Option.Option<number>;
  readonly useDocker: boolean;
  readonly legacyBundle: boolean;
}

interface DeployFunctionsDependencies {
  readonly api: ApiClient;
  /** `SUPABASE_API_MAX_RETRIES`; none keeps this command's own retries. */
  readonly apiMaxRetries: Option.Option<number>;
  readonly flagCwd: string;
  readonly projectRoot: string;
  readonly supabaseDir: string;
  /**
   * The CLI injects `functionsLocalConfigLoader` so this file never imports the
   * command tree directly — see {@link FunctionsLocalConfigLoader}.
   */
  readonly localConfigLoader: FunctionsLocalConfigLoader;
  readonly rawArgs: ReadonlyArray<string>;
  readonly edgeRuntimeVersion: string;
  readonly projectRef: string;
  readonly onUploadComplete?: (
    slugs: ReadonlyArray<string>,
    nothingToDeployMessage: Option.Option<string>,
  ) => Effect.Effect<void>;
  /**
   * Optional shell-specific styling hooks. All default to identity (plain text); keeping them
   * injected keeps this shared module free of CLI-specific rendering.
   * - `styleEmphasis`: the slug in the stderr `Bundling Function:` line and the functions dir in
   *   the no-functions error.
   * - `styleWarning`: the `WARNING:` token on the "Docker is not running" fallback line.
   */
  readonly styleEmphasis?: (text: string) => string;
  readonly styleWarning?: (text: string) => string;
}

export interface ResolvedDeployFunctionConfig {
  readonly slug: string;
  readonly enabled: boolean;
  readonly verifyJwt?: boolean;
  readonly entrypoint: string;
  readonly importMap: string;
  readonly staticFiles: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

interface SourceDeployMetadata {
  readonly name: string;
  readonly verify_jwt?: boolean;
  readonly entrypoint_path: string;
  readonly import_map_path: string;
  readonly static_patterns: ReadonlyArray<string>;
}

interface BundledDeployMetadata {
  readonly name: string;
  readonly verify_jwt?: boolean;
  readonly entrypoint_path: string;
  readonly import_map_path?: string;
  readonly static_patterns?: ReadonlyArray<string>;
  readonly sha256: string;
}

interface BundledFunction {
  readonly slug: string;
  readonly metadata: BundledDeployMetadata;
  readonly body: Uint8Array;
}

type RemoteFunction = typeof FunctionResponse_Output.Type;
type DeployFunctionResponse = typeof operationDefinitions.v1DeployAFunction.outputSchema.Type;
type BulkUpdateFunction =
  (typeof operationDefinitions.v1BulkUpdateFunctions.inputSchema.Type.body)[number];
const nullableOptionalFunctionListFields = new Set([
  "verify_jwt",
  "import_map",
  "entrypoint_path",
  "ezbr_sha256",
]);
const nullableOptionalDeployFunctionFields = new Set([
  ...nullableOptionalFunctionListFields,
  "import_map_path",
]);
const defaultManifestFunctionConfig: ManifestFunctionConfig = {
  enabled: true,
  verify_jwt: true,
  import_map: "",
  entrypoint: "",
  static_files: [],
  env: {},
};

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeFunctionListResponseSchema = Schema.decodeUnknownEffect(
  Schema.Array(FunctionResponse_Output),
);
const decodeDeployFunctionResponseSchema = Schema.decodeUnknownEffect(
  operationDefinitions.v1DeployAFunction.outputSchema,
);

function omitNullableFields(value: unknown, fields: ReadonlySet<string>) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).filter(([key, field]) => field !== null || !fields.has(key)),
  );
}

function decodeDeployFunctionResponse(
  body: string,
): Effect.Effect<DeployFunctionResponse, Schema.SchemaError> {
  return decodeJson(body).pipe(
    Effect.flatMap((value) =>
      decodeDeployFunctionResponseSchema(
        omitNullableFields(value, nullableOptionalDeployFunctionFields),
      ),
    ),
  );
}

function decodeFunctionListResponse(
  body: string,
): Effect.Effect<ReadonlyArray<RemoteFunction>, Schema.SchemaError> {
  return decodeJson(body).pipe(
    Effect.flatMap((value) =>
      decodeFunctionListResponseSchema(
        Array.isArray(value)
          ? value.map((item) => omitNullableFields(item, nullableOptionalFunctionListFields))
          : value,
      ),
    ),
  );
}

// Formats a raw response body for an unexpected-status error message: re-stringifies JSON so the
// message stays byte-identical to a parsed-then-stringified body, falling back to raw text
// otherwise.
function formatUnexpectedStatusBody(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

function mapTransportError(
  prefix: string,
  error: unknown,
): FunctionsApiTransportError | SupabaseApiInputError | HttpBody.HttpBodyError {
  // The request mixes user input with CLI-generated bundle metadata. Preserve
  // validation/build failures so their provenance is not inferred from text.
  if (error instanceof SupabaseApiInputError || error instanceof HttpBody.HttpBodyError) {
    return error;
  }

  if (HttpClientError.isHttpClientError(error)) {
    const description = error.reason.description ?? error.reason._tag;
    return new FunctionsApiTransportError({ message: `${prefix}: ${description}` });
  }

  if (error instanceof Error) {
    return new FunctionsApiTransportError({ message: `${prefix}: ${error.message}` });
  }

  return new FunctionsApiTransportError({ message: `${prefix}: ${String(error)}` });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwnKey(value: Readonly<Record<string, unknown>> | undefined, key: string) {
  return value !== undefined && Object.prototype.hasOwnProperty.call(value, key);
}

export function rawFunctionConfigRecord(
  document: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const functions = document?.["functions"];
  if (!isRecord(functions)) {
    return {};
  }

  const configs: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [slug, config] of Object.entries(functions)) {
    if (isRecord(config)) {
      configs[slug] = config;
    }
  }
  return configs;
}

function validateDeploySlug(slug: string): Effect.Effect<void, InvalidFunctionDeploySlugError> {
  if (validateFunctionSlugMessage(slug) === undefined) {
    return Effect.void;
  }

  return Effect.fail(new InvalidFunctionDeploySlugError({ message: invalidFunctionSlugDetail }));
}

function isDenoConfigFile(path: Path.Path, pathname: string) {
  const name = path.basename(pathname).toLowerCase();
  return name === "deno.json" || name === "deno.jsonc";
}

/**
 * Presence-based `Option.some(value)` when `--<flagName>` was passed
 * explicitly after `commandPath`;
 * `Option.none()` otherwise. Used only by `deployFunctions`'s
 * `--no-verify-jwt` override below — kept private per this file's own
 * "used by one command only -> keep it in the command's own directory" rule.
 */
function explicitBooleanFlag(
  rawArgs: ReadonlyArray<string>,
  commandPath: ReadonlyArray<string>,
  flagName: string,
  value: boolean,
) {
  return hasExplicitLongFlag(rawArgs, commandPath, flagName) ? Option.some(value) : Option.none();
}

/**
 * Must stay in sync with `CLI_WORKDIR_LABEL`
 * (`command-internal/docker-ids.ts:95`) — same string literal, kept as a
 * separate copy here rather than imported so `shared/` does not depend on the
 * command tree. Read back by `cleanupStartSecrets` so a later
 * `stop`/`rollbackStart` can reclaim this container's staged-secret
 * directory using its OWN workdir rather than the caller's cwd.
 */
export const dockerWorkdirLabel = "com.supabase.cli.workdir";
/**
 * The eszip bundler container receives only `NPM_CONFIG_REGISTRY` from the host environment.
 * `NPM_AUTH_TOKEN` is intentionally not forwarded, even though a caller might expect it to be.
 */
const dockerNpmEnvNames = ["NPM_CONFIG_REGISTRY"] as const;

function toBundledFileUrl(path: Path.Path, hostPath: string) {
  const url = new URL("file:///");
  url.pathname = toDockerPath(hostPath, path).replaceAll("%", "%25");
  return url.toString();
}

export interface DockerBind {
  readonly hostPath: string;
  readonly containerPath: string;
  readonly mode: "ro" | "rw";
  readonly externalScope: boolean;
}

export function formatDockerBind(bind: DockerBind) {
  return `${bind.hostPath}:${bind.containerPath}:${bind.mode}`;
}

/**
 * Drops every bind another bind already supplies verbatim: same mode, host
 * path strictly beneath the other's, container path at the same relative
 * offset. The import walker and import-map target enumeration routinely emit
 * such pairs, and Docker rejects `docker cp` into a created container whose config nests a file
 * bind inside a read-only parent bind. A bind that overrides its parent's source, mode, or
 * container mapping is never collapsed.
 */
export function pruneRedundantDockerBinds(
  binds: ReadonlyArray<DockerBind>,
): ReadonlyArray<DockerBind> {
  const entries = binds.map((bind) => ({ bind, host: toSlash(bind.hostPath) }));
  const isCovered = (child: { readonly bind: DockerBind; readonly host: string }) =>
    entries.some((parent) => {
      if (parent.bind.mode !== child.bind.mode) {
        return false;
      }
      // Only a root path keeps its trailing separator through resolve/realpath,
      // so each prefix appends one exactly when its own side lacks it; the
      // host-equality guard is what then keeps a root bind from covering
      // itself.
      const hostPrefix = parent.host.endsWith("/") ? parent.host : `${parent.host}/`;
      const containerPrefix = parent.bind.containerPath.endsWith("/")
        ? parent.bind.containerPath
        : `${parent.bind.containerPath}/`;
      return (
        child.host !== parent.host &&
        child.host.startsWith(hostPrefix) &&
        child.bind.containerPath === `${containerPrefix}${child.host.slice(hostPrefix.length)}`
      );
    });
  return entries.filter((entry) => !isCovered(entry)).map((entry) => entry.bind);
}

function dockerNpmEnv(env: NodeJS.ProcessEnv = ambientEnvironment()): ReadonlyArray<string> {
  return dockerNpmEnvNames.flatMap((name) => {
    const value = env[name];
    return value === undefined || value === "" ? [] : [name];
  });
}

function toApiRelativePath(path: Path.Path, cwd: string, hostPath: string) {
  const resolved = path.resolve(hostPath);
  const relativePath = path.relative(cwd, resolved);
  return toSlash(relativePath.length > 0 ? relativePath : path.basename(resolved));
}

function isContainedPath(path: Path.Path, root: string, candidate: string) {
  const relativePath = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relativePath === "" ||
    (!path.isAbsolute(relativePath) &&
      relativePath !== ".." &&
      !relativePath.startsWith(`..${path.sep}`))
  );
}

function isContainedInAnyPath(path: Path.Path, roots: ReadonlyArray<string>, candidate: string) {
  return roots.some((root) => isContainedPath(path, root, candidate));
}

const hostError = (pathname: string) => (error: PlatformError.PlatformError) =>
  nativePlatformFailure(error, pathname).cause;

const unknownHostError = (pathname: string) => (error: PlatformError.PlatformError) =>
  new Cause.UnknownError(hostError(pathname)(error), "An error occurred in Effect.tryPromise");

const debugEnvEnabled = Config.option(Config.String("DEBUG")).pipe(
  Effect.map(Option.exists((value) => value === "true")),
  Effect.orDie,
);

function hasErrorCode(error: Error, code: string) {
  return "code" in error && error.code === code;
}

const hostRealPath = Effect.fnUntraced(function* (pathname: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(pathname).pipe(Effect.mapError(hostError(pathname)));
});

const hostReadFile = Effect.fnUntraced(function* (pathname: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFile(pathname).pipe(Effect.mapError(hostError(pathname)));
});

const hostStat = Effect.fnUntraced(function* (pathname: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(pathname).pipe(Effect.mapError(hostError(pathname)));
});

/**
 * Rejects any path containing a `..` segment before it's uploaded. A workdir that differs from
 * the git root can otherwise produce a multipart `File` name like
 * `../packages/shared/src/index.ts` that escapes the anchor directory.
 */
function hasParentPathSegment(relativePath: string) {
  return toSlash(relativePath)
    .split("/")
    .some((segment) => segment === "..");
}

const realpathIfExists = Effect.fnUntraced(function* (pathname: string) {
  const path = yield* Path.Path;
  return yield* hostRealPath(path.resolve(pathname)).pipe(
    Effect.catchIf(
      // ENOTDIR (a path routed through a file) is as nonexistent as ENOENT here.
      (error) => hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR"),
      () => Effect.succeed(path.resolve(pathname)),
    ),
  );
});

const resolveFunctionsSourceRoot = Effect.fnUntraced(function* (projectRoot: string) {
  const path = yield* Path.Path;
  return Option.getOrElse(yield* findGitRootPath(projectRoot), () => path.resolve(projectRoot));
});

function humanSize(bytes: number) {
  if (bytes < 1000) {
    return `${bytes} B`;
  }
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes;
  let index = -1;
  while (value >= 1000 && index < units.length - 1) {
    value /= 1000;
    index += 1;
  }
  const precision = value >= 10 ? 0 : 1;
  return `${value.toFixed(precision)} ${units[index]}`;
}

function resolveImportTarget(path: Path.Path, jsonPath: string, target: string) {
  if (target.startsWith("/")) {
    return target;
  }

  try {
    const parsed = new URL(target);
    if (parsed.protocol.length > 0) {
      return target;
    }
  } catch {
    // Fall through.
  }

  const resolved = toSlash(path.join(path.dirname(jsonPath), target));
  const normalized =
    resolved.startsWith("/") ||
    WINDOWS_ABSOLUTE_PATH.test(resolved) ||
    resolved.startsWith("./") ||
    resolved.startsWith("../")
      ? resolved
      : `./${resolved}`;
  return target.endsWith("/") && !normalized.endsWith("/") ? `${normalized}/` : normalized;
}

function isRemoteImportTarget(target: string) {
  if (target.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(target)) {
    return false;
  }
  try {
    const parsed = new URL(target);
    return parsed.protocol.length > 0;
  } catch {
    return false;
  }
}

function getObjectProperty(input: object, key: string): unknown {
  return Reflect.get(input, key);
}

const readStringMap = Effect.fnUntraced(function* (input: unknown, fieldName: string) {
  if (input === undefined) {
    return {};
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return yield* new FunctionDeployError({
      message: `failed to parse import map: expected ${fieldName} to be an object`,
    });
  }

  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string") {
      return yield* new FunctionDeployError({
        message: `failed to parse import map: expected ${fieldName}.${key} to be a string`,
      });
    }
    values[key] = value;
  }
  return values;
});

class ImportMapFile {
  readonly imports: Record<string, string>;
  readonly scopes: Record<string, Record<string, string>>;
  readonly importMapReference: string;

  constructor(
    imports: Record<string, string> = {},
    scopes: Record<string, Record<string, string>> = {},
    importMapReference = "",
  ) {
    this.imports = imports;
    this.scopes = scopes;
    this.importMapReference = importMapReference;
  }

  static readonly fromUnknown = Effect.fnUntraced(function* (input: unknown) {
    const imports: Record<string, string> = {};
    const scopes: Record<string, Record<string, string>> = {};
    let importMapReference = "";

    if (typeof input === "object" && input !== null) {
      const importMap = getObjectProperty(input, "importMap");
      if (typeof importMap === "string") {
        importMapReference = importMap;
      }

      Object.assign(imports, yield* readStringMap(getObjectProperty(input, "imports"), "imports"));

      const rawScopes = getObjectProperty(input, "scopes");
      if (rawScopes === undefined) {
        return new ImportMapFile(imports, scopes, importMapReference);
      }
      if (typeof rawScopes !== "object" || rawScopes === null || Array.isArray(rawScopes)) {
        return yield* new FunctionDeployError({
          message: "failed to parse import map: expected scopes to be an object",
        });
      }
      for (const [scopeName, scopeValue] of Object.entries(rawScopes)) {
        scopes[scopeName] = yield* readStringMap(scopeValue, `scopes.${scopeName}`);
      }
    }

    return new ImportMapFile(imports, scopes, importMapReference);
  });

  isReference() {
    return (
      Object.keys(this.imports).length === 0 &&
      Object.keys(this.scopes).length === 0 &&
      this.importMapReference.length > 0
    );
  }

  resolve(path: Path.Path, jsonPath: string) {
    const imports = Object.fromEntries(
      Object.entries(this.imports).map(([key, value]) => [
        key,
        resolveImportTarget(path, jsonPath, value),
      ]),
    );
    const scopes = Object.fromEntries(
      Object.entries(this.scopes).map(([scopeName, scopeValue]) => [
        resolveImportTarget(path, jsonPath, scopeName),
        Object.fromEntries(
          Object.entries(scopeValue).map(([key, value]) => [
            key,
            resolveImportTarget(path, jsonPath, value),
          ]),
        ),
      ]),
    );
    return new ImportMapFile(imports, scopes, this.importMapReference);
  }
}

const parseImportMapContents = (contents: Uint8Array) =>
  Effect.try({
    try: () => parseJsonc(new TextDecoder().decode(contents)),
    catch: (error) =>
      new FunctionImportMapSyntaxError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

const loadImportMapFile = Effect.fnUntraced(function* <E = never, R = never>(
  pathname: string,
  onRead?: (pathname: string, contents: Uint8Array) => Effect.Effect<void, E, R>,
) {
  const path = yield* Path.Path;
  const seen = new Set<string>();
  let current = pathname;
  for (;;) {
    const resolvedPath = path.resolve(current);
    if (seen.has(resolvedPath)) {
      return yield* new FunctionDeployError({ message: `cyclic import map reference: ${current}` });
    }
    seen.add(resolvedPath);
    const contents = yield* hostReadFile(current);
    if (onRead !== undefined) {
      yield* onRead(current, contents);
    }
    const parsed = yield* parseImportMapContents(contents);
    const importMap = (yield* ImportMapFile.fromUnknown(parsed)).resolve(path, toSlash(current));
    if (!(isDenoConfigFile(path, current) && importMap.isReference())) {
      return importMap;
    }
    current = path.join(path.dirname(current), importMap.importMapReference);
  }
});

function substituteImportMapValue(
  mappings: Readonly<Record<string, string>>,
  specifier: string,
): string | undefined {
  let match: [string, string] | undefined;
  for (const entry of Object.entries(mappings)) {
    const [prefix, value] = entry;
    if (prefix.length === 0) {
      continue;
    }
    // Import-maps spec (implemented by Deno): a key matches exactly, or as a prefix only when it
    // ends with "/", unlike a naive prefix match.
    if (prefix.endsWith("/")) {
      // Spec normalization: a `/`-suffixed key whose address lacks a trailing
      // `/` is an invalid mapping — dropped, not concatenated.
      if (!value.endsWith("/") || !specifier.startsWith(prefix)) {
        continue;
      }
    } else if (specifier !== prefix) {
      continue;
    }
    if (match === undefined || prefix.length > match[0].length) {
      match = entry;
    }
  }
  if (match === undefined) {
    return undefined;
  }
  return match[1] + specifier.slice(match[0].length);
}

function resolveImportSpecifier(
  importMap: ImportMapFile,
  currentPath: string,
  specifier: string,
): { readonly path: string; readonly substituted: boolean } {
  let resolved = specifier;
  let substituted = false;

  let scopedMappings: Readonly<Record<string, string>> | undefined;
  let scopedPrefixLength = -1;
  for (const [scopeName, scopeValue] of Object.entries(importMap.scopes)) {
    // Same import-maps spec rule as key matching: a scope matches exactly, or
    // as a prefix only when it ends with "/".
    const scopeMatches =
      scopeName === currentPath || (scopeName.endsWith("/") && currentPath.startsWith(scopeName));
    if (!scopeMatches || scopeName.length <= scopedPrefixLength) {
      continue;
    }
    scopedMappings = scopeValue;
    scopedPrefixLength = scopeName.length;
  }

  if (scopedMappings !== undefined) {
    const scopedResolved = substituteImportMapValue(scopedMappings, resolved);
    if (scopedResolved !== undefined) {
      resolved = scopedResolved;
      substituted = true;
    }
  }

  if (!substituted) {
    const importResolved = substituteImportMapValue(importMap.imports, resolved);
    if (importResolved !== undefined) {
      resolved = importResolved;
      substituted = true;
    }
  }

  return { path: resolved, substituted };
}

const walkImportPaths = Effect.fnUntraced(function* <
  FileError,
  FileServices,
  WarningError,
  WarningServices,
>(
  importMap: ImportMapFile,
  srcPath: string,
  allowedRoots: ReadonlyArray<string>,
  displayRoot: string,
  onFile: (pathname: string, contents: Uint8Array) => Effect.Effect<void, FileError, FileServices>,
  onWarning: (message: string) => Effect.Effect<void, WarningError, WarningServices>,
) {
  const path = yield* Path.Path;
  const seen = new Set<string>();
  const queue = [toSlash(srcPath)];

  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);

    const contents = yield* Effect.gen(function* () {
      const resolvedCurrent = yield* hostRealPath(path.resolve(current));
      if (!isContainedInAnyPath(path, allowedRoots, resolvedCurrent)) {
        yield* onWarning(`WARN: Skipping import path outside source root: ${current}\n`);
        return Option.none<Uint8Array>();
      }
      return Option.some(yield* hostReadFile(resolvedCurrent));
    }).pipe(
      Effect.catchIf(
        (error) => error instanceof Error && hasErrorCode(error, "ENOENT"),
        () => {
          const message = `failed to read file: open ${toApiRelativePath(path, displayRoot, current)}: no such file or directory`;
          return onWarning(`WARN: ${message}\n`).pipe(Effect.as(Option.none<Uint8Array>()));
        },
      ),
      Effect.catchIf(
        // An ENOTDIR (import path routed through a file) gets a classified, user-facing message
        // instead of an unhandled raw Node error, so telemetry books it as user-fixable config.
        (error) => error instanceof Error && hasErrorCode(error, "ENOTDIR"),
        () =>
          Effect.fail(
            new FunctionImportNotDirectoryError({
              message: `failed to read file: open ${toApiRelativePath(path, displayRoot, current)}: not a directory`,
            }),
          ),
      ),
    );
    if (Option.isNone(contents)) {
      continue;
    }

    yield* onFile(current, contents.value);
    const text = new TextDecoder().decode(contents.value);
    importPathPattern.lastIndex = 0;
    for (const match of text.matchAll(importPathPattern)) {
      const raw = match[1] ?? match[2] ?? match[3];
      if (raw === undefined) {
        continue;
      }

      const currentPath = toSlash(current);
      let { path: modulePath, substituted } = resolveImportSpecifier(
        importMap,
        currentPath,
        raw.trim(),
      );
      modulePath = toSlash(modulePath);

      // A module file needs a dot in the final path segment: a dot earlier in the path
      // (`dist/index.mjs/core`) is a directory-shaped path, not a module file. Not basename():
      // a trailing-slash directory import must yield an empty final segment here.
      const finalSegment = modulePath.slice(modulePath.lastIndexOf("/") + 1);
      if (!finalSegment.includes(".")) {
        continue;
      }
      if (
        !modulePath.startsWith("./") &&
        !modulePath.startsWith("../") &&
        !modulePath.startsWith("/") &&
        !WINDOWS_ABSOLUTE_PATH.test(modulePath)
      ) {
        continue;
      }

      if (!substituted && (modulePath.startsWith("./") || modulePath.startsWith("../"))) {
        modulePath = toSlash(path.join(path.dirname(current), modulePath));
      }

      const resolvedModule = path.resolve(modulePath);
      const containmentPath = yield* realpathIfExists(resolvedModule);
      if (!isContainedInAnyPath(path, allowedRoots, containmentPath)) {
        yield* onWarning(`WARN: Skipping import path outside source root: ${modulePath}\n`);
        continue;
      }
      queue.push(toSlash(resolvedModule));
    }
  }
});

function hasGlobMeta(pattern: string) {
  return pattern.includes("*") || pattern.includes("?") || pattern.includes("[");
}

function defaultFunctionEntrypoint(path: Path.Path, functionsDir: string, slug: string) {
  return path.join(functionsDir, slug, "index.ts");
}

function defaultFunctionImportMap(path: Path.Path, functionsDir: string, slug: string) {
  return path.join(functionsDir, slug, "deno.json");
}

function globToRegExp(pattern: string) {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === undefined) {
      continue;
    }
    const next = pattern[index + 1];
    if (char === "*" && next === "*") {
      source += ".*";
      index += 1;
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    if (char === "[") {
      const closeIndex = pattern.indexOf("]", index + 1);
      if (closeIndex > index + 1) {
        const content = pattern.slice(index + 1, closeIndex);
        source += `[${content.startsWith("!") ? `^${content.slice(1)}` : content}]`;
        index = closeIndex;
        continue;
      }
    }
    source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  source += "$";
  return new RegExp(source);
}

function globBaseDirectory(path: Path.Path, pattern: string) {
  const normalized = toSlash(pattern);
  if (!hasGlobMeta(normalized)) {
    return path.dirname(normalized);
  }
  const parts = normalized.split("/");
  const stableParts: string[] = [];
  for (const part of parts) {
    if (part.includes("*") || part.includes("?") || part.includes("[")) {
      break;
    }
    stableParts.push(part);
  }
  if (stableParts.length === 0) {
    return ".";
  }
  return stableParts.join("/");
}

const isNonSymlinkDirectory = Effect.fnUntraced(function* (pathname: string) {
  const fs = yield* FileSystem.FileSystem;
  const isDirectory = yield* fs.stat(pathname).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (!isDirectory) {
    return false;
  }
  return !(yield* Effect.isSuccess(fs.readLink(pathname)));
});

const listPathsRecursive: (
  root: string,
) => Effect.Effect<ReadonlyArray<string>, Error, FileSystem.FileSystem | Path.Path> =
  Effect.fnUntraced(function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedRoot = path.resolve(root);
    const entries = yield* fs
      .readDirectory(resolvedRoot)
      .pipe(Effect.mapError(hostError(resolvedRoot)));
    const paths: string[] = [];
    for (const entry of entries) {
      const pathname = path.join(resolvedRoot, entry);
      paths.push(pathname);
      if (yield* isNonSymlinkDirectory(pathname)) {
        paths.push(...(yield* listPathsRecursive(pathname)));
      }
    }
    return paths;
  });

const expandStaticPattern = Effect.fnUntraced(function* (pattern: string) {
  const path = yield* Path.Path;
  if (!hasGlobMeta(pattern)) {
    yield* hostStat(pattern).pipe(
      Effect.mapError(
        () => new FunctionDeployError({ message: `no files matched pattern: ${pattern}` }),
      ),
    );
    return [pattern];
  }

  const baseDir = globBaseDirectory(path, pattern);
  const matcher = yield* Effect.try({
    try: () => globToRegExp(toSlash(path.resolve(pattern))),
    catch: (cause) =>
      new FunctionDeployError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
  const candidates = yield* listPathsRecursive(baseDir).pipe(
    Effect.mapError((error) =>
      hasErrorCode(error, "ENOENT")
        ? new FunctionDeployError({ message: `no files matched pattern: ${pattern}` })
        : error,
    ),
  );
  const matches = candidates.filter((candidate) => matcher.test(toSlash(path.resolve(candidate))));
  if (matches.length === 0) {
    return yield* new FunctionDeployError({ message: `no files matched pattern: ${pattern}` });
  }
  return matches;
});

const forEachLocalImportMapTarget = Effect.fnUntraced(function* <E, R>(
  importMap: ImportMapFile,
  onTarget: (pathname: string, kind: "import" | "scope") => Effect.Effect<void, E, R>,
) {
  for (const target of Object.values(importMap.imports)) {
    if (isRemoteImportTarget(target)) {
      continue;
    }
    yield* onTarget(target, "import");
  }
  for (const scope of Object.values(importMap.scopes)) {
    for (const target of Object.values(scope)) {
      if (isRemoteImportTarget(target)) {
        continue;
      }
      yield* onTarget(target, "scope");
    }
  }
});

const walkLocalImportMapTargetImports = Effect.fnUntraced(function* <
  FileError,
  FileServices,
  WarningError,
  WarningServices,
>(
  importMap: ImportMapFile,
  pathname: string,
  allowedRoots: ReadonlyArray<string>,
  displayRoot: string,
  onFile: (pathname: string, contents: Uint8Array) => Effect.Effect<void, FileError, FileServices>,
  onWarning: (message: string) => Effect.Effect<void, WarningError, WarningServices>,
) {
  if ((yield* hostStat(pathname)).type === "Directory") {
    return;
  }
  yield* walkImportPaths(importMap, pathname, allowedRoots, displayRoot, onFile, onWarning);
});

const isFile = Effect.fnUntraced(function* (pathname: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(pathname).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

const resolveImportMapAllowedRoots = Effect.fnUntraced(function* (
  projectRoot: string,
  importMapPath: string,
) {
  const path = yield* Path.Path;
  const realProjectRoot = yield* hostRealPath(projectRoot);
  const allowedRoots = [realProjectRoot];
  if (importMapPath.length === 0) {
    return allowedRoots;
  }

  const realImportMapPath = yield* hostRealPath(importMapPath);
  if (!isContainedPath(path, realProjectRoot, realImportMapPath)) {
    allowedRoots.push(path.dirname(realImportMapPath));
  }
  if (isDenoConfigFile(path, importMapPath)) {
    const contents = yield* hostReadFile(importMapPath);
    const parsed = yield* parseImportMapContents(contents);
    const importMap = yield* ImportMapFile.fromUnknown(parsed);
    if (importMap.importMapReference.length > 0) {
      const referencedImportMapPath = yield* hostRealPath(
        path.join(path.dirname(importMapPath), importMap.importMapReference),
      );
      if (!isContainedPath(path, realProjectRoot, referencedImportMapPath)) {
        allowedRoots.push(path.dirname(referencedImportMapPath));
      }
    }
  }
  return allowedRoots;
});

const collectSourceDeployFiles = Effect.fnUntraced(function* (
  sourceRoot: string,
  workdir: string,
  config: ResolvedDeployFunctionConfig,
  metadata: SourceDeployMetadata,
  outputRaw: (text: string) => Effect.Effect<void, never>,
) {
  const path = yield* Path.Path;
  const files: Array<File> = [];
  const realSourceRoot = yield* hostRealPath(sourceRoot);
  const importMapAllowedRoots = yield* resolveImportMapAllowedRoots(sourceRoot, config.importMap);
  const uploadedAssets = new Set<string>();

  const appendAsset = Effect.fnUntraced(function* (
    pathname: string,
    contents: Uint8Array,
    realPathname: string,
  ) {
    if (uploadedAssets.has(realPathname)) {
      return;
    }
    uploadedAssets.add(realPathname);
    // Uploaded file names are anchored at the workdir, not at `sourceRoot` — see the note in
    // `deployViaApi`.
    const relativePath = toApiRelativePath(path, workdir, pathname);
    if (hasParentPathSegment(relativePath)) {
      return yield* new FunctionDeployError({
        message: `failed to read file: open ${relativePath}: invalid argument`,
      });
    }
    yield* outputRaw(`Uploading asset (${config.slug}): ${relativePath}\n`);
    files.push(new File([contents], relativePath));
  });

  const uploadAsset = Effect.fnUntraced(function* (pathname: string, contents: Uint8Array) {
    const realPathname = yield* hostRealPath(pathname);
    if (!isContainedPath(path, realSourceRoot, realPathname)) {
      return yield* new FunctionDeployError({
        message: `refusing to upload asset outside source root: ${pathname}`,
      });
    }
    yield* appendAsset(pathname, contents, realPathname);
  });

  const uploadImportMapAsset = Effect.fnUntraced(function* (
    pathname: string,
    contents: Uint8Array,
  ) {
    const realPathname = yield* hostRealPath(pathname);
    if (!isContainedInAnyPath(path, importMapAllowedRoots, realPathname)) {
      return yield* new FunctionDeployError({
        message: `refusing to upload import map outside allowed roots: ${pathname}`,
      });
    }
    yield* appendAsset(pathname, contents, realPathname);
  });

  const uploadImportMapTargetAsset = Effect.fnUntraced(function* (
    pathname: string,
    contents: Uint8Array,
  ) {
    const realPathname = yield* hostRealPath(pathname);
    if (!isContainedInAnyPath(path, importMapAllowedRoots, realPathname)) {
      yield* outputRaw(`WARN: Skipping import path outside source root: ${pathname}\n`);
      return;
    }
    yield* appendAsset(pathname, contents, realPathname);
  });

  const uploadScopeTarget = Effect.fnUntraced(function* (pathname: string) {
    const target = yield* hostRealPath(pathname).pipe(
      Effect.zipWith(hostStat(pathname), (resolvedPath, pathInfo) =>
        Option.some({ resolvedPath, pathInfo }),
      ),
      Effect.catchIf(
        (error) => hasErrorCode(error, "ENOTDIR"),
        () =>
          outputRaw(`WARN: Skipping import map target that is not a directory: ${pathname}\n`).pipe(
            Effect.as(Option.none()),
          ),
      ),
    );
    if (Option.isNone(target)) {
      return;
    }
    const { resolvedPath, pathInfo } = target.value;
    if (!isContainedInAnyPath(path, importMapAllowedRoots, resolvedPath)) {
      yield* outputRaw(`WARN: Skipping import path outside source root: ${pathname}\n`);
      return;
    }
    if (pathInfo.type !== "Directory") {
      yield* uploadImportMapTargetAsset(pathname, yield* hostReadFile(pathname));
      yield* walkLocalImportMapTargetImports(
        importMap,
        pathname,
        importMapAllowedRoots,
        workdir,
        uploadImportMapTargetAsset,
        outputRaw,
      );
      return;
    }
    const nestedPaths = yield* listPathsRecursive(pathname);
    for (const nestedPath of nestedPaths) {
      if ((yield* hostStat(nestedPath)).type === "Directory") {
        continue;
      }
      const resolvedNestedPath = yield* hostRealPath(nestedPath);
      if (!isContainedInAnyPath(path, importMapAllowedRoots, resolvedNestedPath)) {
        yield* outputRaw(`WARN: Skipping import path outside source root: ${nestedPath}\n`);
        continue;
      }
      yield* uploadImportMapTargetAsset(nestedPath, yield* hostReadFile(nestedPath));
    }
  });

  if (metadata.import_map_path !== undefined && metadata.import_map_path.length > 0) {
    yield* loadImportMapFile(config.importMap, uploadImportMapAsset);
  }

  for (const pattern of config.staticFiles) {
    const matches = yield* expandStaticPattern(pattern).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        outputRaw(`WARN: ${error.message}\n`).pipe(Effect.as(Option.none<ReadonlyArray<string>>())),
      ),
    );
    if (Option.isNone(matches)) {
      continue;
    }
    for (const pathname of matches.value) {
      if ((yield* hostStat(pathname)).type === "Directory") {
        return yield* new FunctionDeployError({ message: `file path is a directory: ${pathname}` });
      }
      yield* uploadAsset(pathname, yield* hostReadFile(pathname));
    }
  }

  const importMap =
    metadata.import_map_path !== undefined && metadata.import_map_path.length > 0
      ? yield* loadImportMapFile(config.importMap)
      : new ImportMapFile();
  yield* walkImportPaths(
    importMap,
    config.entrypoint,
    [realSourceRoot],
    workdir,
    uploadAsset,
    outputRaw,
  );
  yield* forEachLocalImportMapTarget(importMap, uploadScopeTarget);

  return files;
});

interface LegacySourceTreeFile {
  /** Forward-slash path relative to the project root. */
  readonly path: string;
  readonly contents: Uint8Array;
}

/**
 * The import map `functions deploy` picks for a function with none configured: a `deno.json` or
 * `deno.jsonc` beside the entry, else the shared `supabase/functions/import_map.json`.
 */
const discoverLegacyImportMap = Effect.fnUntraced(function* (
  projectRoot: string,
  entrypoint: string,
) {
  const path = yield* Path.Path;
  const candidates = [
    path.join(path.dirname(entrypoint), "deno.json"),
    path.join(path.dirname(entrypoint), "deno.jsonc"),
    path.join(projectRoot, SUPABASE_FUNCTIONS_DIR, "import_map.json"),
  ];
  for (const candidate of candidates) {
    if (yield* isFile(candidate)) {
      return candidate;
    }
  }
  return "";
});

/**
 * The files `functions deploy` would upload for one function with no static files, minus those
 * under `skipUnder`: its import walk from the entry, bounded by the git root, plus its import map
 * and local import-map targets. Without `importMap`, the map is the one deploy picks for a
 * function with none configured. Only warnings reach `onWarning`; the per-file upload lines stay
 * with deploy.
 */
export const collectLegacySourceTree = Effect.fn("functions.collectLegacySourceTree")(
  function* (input: {
    readonly name: string;
    readonly projectRoot: string;
    readonly entrypoint: string;
    readonly importMap?: string;
    /** Forward-slash directory, relative to the project root, whose files the caller already has. */
    readonly skipUnder?: string;
    readonly onWarning: (text: string) => Effect.Effect<void>;
  }) {
    const path = yield* Path.Path;
    const sourceRoot = yield* resolveFunctionsSourceRoot(input.projectRoot);
    const config: ResolvedDeployFunctionConfig = {
      slug: input.name,
      enabled: true,
      entrypoint: input.entrypoint,
      importMap:
        input.importMap ?? (yield* discoverLegacyImportMap(input.projectRoot, input.entrypoint)),
      staticFiles: [],
      env: {},
    };
    const files = yield* collectSourceDeployFiles(
      sourceRoot,
      input.projectRoot,
      config,
      createSourceMetadata(path, input.projectRoot, config),
      (text) => (text.startsWith("WARN:") ? input.onWarning(text) : Effect.void),
    );
    const collected: Array<LegacySourceTreeFile> = [];
    for (const file of files) {
      if (input.skipUnder !== undefined && file.name.startsWith(`${input.skipUnder}/`)) {
        continue;
      }
      const contents = yield* Effect.tryPromise({
        try: () => file.arrayBuffer(),
        catch: () => new FunctionDeployError({ message: `failed to read file: ${file.name}` }),
      });
      collected.push({ path: file.name, contents: new Uint8Array(contents) });
    }
    return collected;
  },
);

/**
 * Server-recorded metadata paths are anchored at the workdir, with forward slashes regardless of
 * platform — see the note in `deployViaApi`.
 */
function createSourceMetadata(
  path: Path.Path,
  workdir: string,
  config: ResolvedDeployFunctionConfig,
  remote?: RemoteFunction,
): SourceDeployMetadata {
  const verifyJwt = config.verifyJwt ?? remote?.verify_jwt;
  return {
    name: config.slug,
    ...(verifyJwt === undefined ? {} : { verify_jwt: verifyJwt }),
    entrypoint_path: toApiRelativePath(path, workdir, config.entrypoint),
    import_map_path:
      config.importMap.length > 0 ? toApiRelativePath(path, workdir, config.importMap) : "",
    static_patterns: config.staticFiles.map((pathname) =>
      toApiRelativePath(path, workdir, pathname),
    ),
  };
}

function createBundledMetadata(
  path: Path.Path,
  config: ResolvedDeployFunctionConfig,
  sha256: string,
): BundledDeployMetadata {
  return {
    name: config.slug,
    ...(config.verifyJwt === undefined ? {} : { verify_jwt: config.verifyJwt }),
    entrypoint_path: toBundledFileUrl(path, config.entrypoint),
    sha256,
    ...(config.importMap.length > 0
      ? { import_map_path: toBundledFileUrl(path, config.importMap) }
      : {}),
    ...(config.staticFiles.length > 0
      ? { static_patterns: config.staticFiles.map((pathname) => toBundledFileUrl(path, pathname)) }
      : {}),
  };
}

function sanitizeDockerBinds(
  path: Path.Path,
  binds: ReadonlyArray<DockerBind>,
  functionsDir: string,
  outputDir: string,
) {
  const normalizedFunctionsDir = `${toSlash(path.resolve(functionsDir))}/`;
  const normalizedOutputDir = `${toSlash(path.resolve(outputDir))}/`;
  const seen = new Set<string>();
  const result: DockerBind[] = [];

  for (const bind of binds) {
    const normalizedHostPath = toSlash(path.resolve(bind.hostPath));
    if (
      normalizedHostPath.startsWith(normalizedFunctionsDir) ||
      normalizedHostPath.startsWith(normalizedOutputDir)
    ) {
      continue;
    }
    const key = formatDockerBind(bind);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(bind);
    }
  }

  return result;
}

type DockerBindsOptions = {
  readonly additionalModuleRoots?: ReadonlyArray<string>;
  readonly onWarning?: (message: string) => Effect.Effect<void>;
  readonly skipMissingImportMapTargets?: boolean;
  /** Resolved marker presence, including an explicitly empty project value. */
  readonly bitbucketCloneDirDefined?: boolean;
};

// Detached so an interrupt stops waiting without stopping the walk; only this join observes it.
const joinDetached = <A, E, R>(walk: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.forkDetach(walk, { startImmediately: true }), Fiber.join);

export const buildDockerBinds = Effect.fnUntraced(function* (
  projectId: string,
  functionsDir: string,
  outputDir: string,
  config: ResolvedDeployFunctionConfig,
  options: DockerBindsOptions = {},
) {
  const path = yield* Path.Path;
  const sourceRoot = yield* resolveFunctionsSourceRoot(path.resolve(functionsDir, "..", ".."));
  return yield* joinDetached(
    buildDockerBindsWithin(sourceRoot, projectId, functionsDir, outputDir, config, options),
  ).pipe(Effect.orDie);
});

const buildDockerBindsWithin = Effect.fnUntraced(function* (
  sourceRoot: string,
  projectId: string,
  functionsDir: string,
  outputDir: string,
  config: ResolvedDeployFunctionConfig,
  options: DockerBindsOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostFunctionsDir = path.resolve(functionsDir);
  const hostOutputDir = path.resolve(outputDir);
  const realSourceRoot = yield* hostRealPath(sourceRoot);
  const moduleRoots = [
    realSourceRoot,
    ...(yield* Effect.forEach(
      options.additionalModuleRoots ?? [],
      (root) => Effect.option(fs.realPath(root)),
      { concurrency: "unbounded" },
    )).flatMap(Option.toArray),
  ];
  const importMapAllowedRoots = yield* resolveImportMapAllowedRoots(sourceRoot, config.importMap);
  const binds: DockerBind[] = [
    {
      hostPath: hostFunctionsDir,
      containerPath: toDockerPath(hostFunctionsDir, path),
      mode: "ro",
      externalScope: false,
    },
  ];
  if (options.bitbucketCloneDirDefined !== true) {
    const cacheVolume = edgeRuntimeCacheVolume(projectId);
    binds.unshift({
      hostPath: cacheVolume.name,
      containerPath: cacheVolume.containerPath,
      mode: "rw",
      externalScope: false,
    });
  }

  if (!hostOutputDir.startsWith(hostFunctionsDir)) {
    binds.push({
      hostPath: hostOutputDir,
      containerPath: toDockerPath(hostOutputDir, path),
      mode: "rw",
      externalScope: false,
    });
  }

  const warn = options.onWarning ?? (() => Effect.void);
  const extraBinds: DockerBind[] = [];
  const explicitScopeBinds = new Map<string, DockerBind>();
  const appendBindWithinRoots = Effect.fnUntraced(function* (
    roots: ReadonlyArray<string>,
    pathname: string,
  ) {
    const hostPath = yield* hostRealPath(pathname);
    const contained = isContainedInAnyPath(path, roots, hostPath);
    if (contained) {
      extraBinds.push({
        hostPath,
        containerPath: toDockerPath(hostPath, path),
        mode: "ro",
        externalScope: false,
      });
    }
    return { hostPath, contained };
  });
  const appendProjectBind = (pathname: string, _contents: Uint8Array) =>
    Effect.asVoid(appendBindWithinRoots([realSourceRoot], pathname));
  const appendModuleBind = (pathname: string, _contents: Uint8Array) =>
    Effect.asVoid(appendBindWithinRoots(moduleRoots, pathname));
  const appendImportMapBind = (pathname: string, _contents: Uint8Array) =>
    Effect.asVoid(appendBindWithinRoots(importMapAllowedRoots, pathname));
  const importMap =
    config.importMap.length > 0
      ? yield* loadImportMapFile(config.importMap, appendImportMapBind)
      : new ImportMapFile();
  yield* walkImportPaths(
    importMap,
    config.entrypoint,
    moduleRoots,
    sourceRoot,
    appendModuleBind,
    warn,
  );
  yield* forEachLocalImportMapTarget(importMap, (target, kind) =>
    Effect.gen(function* () {
      const { hostPath, contained } = yield* appendBindWithinRoots(importMapAllowedRoots, target);
      const isDirectory = (yield* hostStat(target)).type === "Directory";
      if (!contained && kind === "scope") {
        const scopeBind: DockerBind = {
          hostPath,
          containerPath: toDockerPath(target, path),
          mode: "ro",
          externalScope: true,
        };
        explicitScopeBinds.set(formatDockerBind(scopeBind), scopeBind);
      }
      if (isDirectory) {
        return;
      }
      yield* walkLocalImportMapTargetImports(
        importMap,
        target,
        importMapAllowedRoots,
        sourceRoot,
        appendImportMapBind,
        () => Effect.void,
      );
    }).pipe(
      // ENOTDIR (a trailing-slash value routed through a file) is never a
      // walkable target regardless of caller: an import that actually
      // reaches through that file still fails via the walker's
      // FunctionImportNotDirectoryError.
      Effect.catchIf(
        (error) => hasErrorCode(error, "ENOTDIR"),
        () => warn(`WARN: Skipping import map target that is not a directory: ${target}\n`),
      ),
      Effect.catchIf(
        (error) => options.skipMissingImportMapTargets === true && hasErrorCode(error, "ENOENT"),
        () => warn(`WARN: Skipping missing import map target: ${target}\n`),
      ),
    ),
  );
  for (const pattern of config.staticFiles) {
    const matches = yield* Effect.option(expandStaticPattern(pattern));
    if (Option.isNone(matches)) {
      continue;
    }
    for (const pathname of matches.value) {
      if ((yield* hostStat(pathname)).type === "Directory") {
        return yield* new FunctionDeployError({ message: `file path is a directory: ${pathname}` });
      }
      yield* appendProjectBind(pathname, new Uint8Array());
    }
  }

  const sanitizedExtraBinds = sanitizeDockerBinds(
    path,
    extraBinds,
    hostFunctionsDir,
    hostOutputDir,
  );
  const occupiedContainerPaths = new Set(
    [...binds, ...sanitizedExtraBinds].map((bind) => bind.containerPath),
  );
  const uniqueScopeBinds: DockerBind[] = [];
  for (const bind of explicitScopeBinds.values()) {
    if (occupiedContainerPaths.has(bind.containerPath)) {
      continue;
    }
    occupiedContainerPaths.add(bind.containerPath);
    uniqueScopeBinds.push(bind);
    yield* warn(
      `WARN: Mounting import map scope target outside the project root: ${bind.hostPath}\n`,
    );
  }

  return [...binds, ...sanitizedExtraBinds, ...uniqueScopeBinds];
});

function shouldUseDenoJsonDiscovery(path: Path.Path, entrypoint: string, importMap: string) {
  return isDenoConfigFile(path, importMap) && path.dirname(importMap) === path.dirname(entrypoint);
}

const shouldUsePackageJsonDiscovery = Effect.fnUntraced(function* (
  entrypoint: string,
  importMap: string,
) {
  if (importMap.length > 0) {
    return false;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.stat(path.join(path.dirname(entrypoint), "package.json")).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

interface BundleFunctionWithDockerOptions {
  readonly projectId: string;
  readonly edgeRuntimeVersion: string;
  readonly functionsDir: string;
  readonly config: ResolvedDeployFunctionConfig;
  /** Already resolved (explicit flag > `SUPABASE_NETWORK_ID` > generated) — see the caller. */
  readonly networkMode: string;
  readonly verbose?: boolean;
  readonly styleEmphasis?: (text: string) => string;
  readonly projectEnvValues?: Readonly<Record<string, string>>;
}

const bundleFunctionWithDocker = Effect.fn("functions.deploy.bundleWithDocker")(function* (
  options: BundleFunctionWithDockerOptions,
) {
  const {
    projectId,
    edgeRuntimeVersion,
    functionsDir,
    config,
    networkMode,
    verbose = false,
    styleEmphasis = (text: string) => text,
    projectEnvValues,
  } = options;
  const bitbucketCloneDirDefined = Option.isSome(yield* bitbucketCloneDir(projectEnvValues));
  const output = yield* Output;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* output.raw(`Bundling Function: ${styleEmphasis(config.slug)}\n`, "stderr");

  const outputRoot = yield* scratchDir(path.resolve(functionsDir, "..", ".."));
  yield* fs
    .makeDirectory(outputRoot, { recursive: true })
    .pipe(Effect.mapError(unknownHostError(outputRoot)));
  const outputPrefix = `.supabase-output-${config.slug}-`;
  const outputDir = yield* fs
    .makeTempDirectory({ directory: outputRoot, prefix: outputPrefix })
    .pipe(Effect.mapError(unknownHostError(path.join(outputRoot, outputPrefix))));
  try {
    // Windows ignores the 0777 mode on mkdir; calling chmod separately
    // would add an NTFS WRITE_ATTRIBUTES requirement.
    if (shouldChmodBundleOutputDirectory(process.platform)) {
      yield* fs.chmod(outputDir, 0o777).pipe(Effect.mapError(hostError(outputDir)));
    }
    const outputPath = path.join(outputDir, "output.eszip");
    // `edgeRuntimeImage` applies the tag verbatim — a `.temp/edge-runtime-version` pin flows
    // through unmodified, `v` prefix or not (see the helper's doc in `functions.shared.ts`).
    const rawImage = edgeRuntimeImage(edgeRuntimeVersion, yield* slimImagesEnabled);
    const binds = yield* buildDockerBinds(projectId, functionsDir, outputDir, config, {
      bitbucketCloneDirDefined,
      onWarning: (message) => output.raw(message, "stderr"),
    });
    // Resolved per function rather than hoisted out of the loop (unlike `download.ts`'s
    // `PulledEdgeRuntimeImage`): the first resolve failure aborts the loop, and the only added
    // cost is one cached `docker image inspect` per function.
    const image = yield* resolveFunctionsDockerImage(rawImage, projectEnvValues);
    yield* ensureDockerNetwork(networkMode, projectId);
    yield* ensureDockerNamedVolume(
      edgeRuntimeCacheVolume(projectId).name,
      projectId,
      projectEnvValues,
    );

    const env: Array<string> = [];
    if (!(yield* shouldUsePackageJsonDiscovery(config.entrypoint, config.importMap))) {
      env.push("DENO_NO_PACKAGE_JSON=1");
    }
    env.push(...dockerNpmEnv());

    const containerArgs = [
      "bundle",
      "--entrypoint",
      toDockerPath(config.entrypoint, path),
      "--output",
      toDockerPath(outputPath, path),
    ];
    if (
      config.importMap.length > 0 &&
      !shouldUseDenoJsonDiscovery(path, config.entrypoint, config.importMap)
    ) {
      containerArgs.push("--import-map", toDockerPath(config.importMap, path));
    }
    for (const staticFile of config.staticFiles) {
      containerArgs.push("--static", toDockerPath(staticFile, path));
    }
    if (verbose || (yield* debugEnvEnabled)) {
      containerArgs.push("--verbose");
    }

    const command = buildFunctionsDockerRunArgs({
      image,
      projectId,
      networkMode,
      binds: binds.map(formatDockerBind),
      env,
      // `functionsDir` is `<workdir>/supabase/functions`, same derivation as `deployViaApi`'s
      // own `projectRoot`.
      workingDir: toDockerPath(path.resolve(functionsDir, "..", ".."), path),
      containerArgs,
    });

    // Live-tees each chunk to `output.raw` as it arrives, rather than buffering the whole run
    // until exit.
    const result = yield* runChildProcess("docker", command, {
      stdout: "pipe",
      stderr: "pipe",
      onStdout: (chunk) => output.raw(chunk, output.format === "text" ? "stdout" : "stderr"),
      onStderr: (chunk) => output.raw(chunk, "stderr"),
    });
    if (result.exitCode !== 0) {
      return yield* new FunctionDeployError({
        message: `failed to bundle function: exit ${result.exitCode}`,
      });
    }

    const eszip = yield* fs.readFile(outputPath).pipe(
      Effect.mapError(
        (error) =>
          new FunctionDeployError({
            message: `failed to open eszip: ${hostError(outputPath)(error).message}`,
          }),
      ),
    );
    const compressed = new Uint8Array(
      Buffer.concat([
        Buffer.from(COMPRESSED_ESZIP_MAGIC),
        brotliCompressSync(eszip, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
          },
        }),
      ]),
    );
    const sha256 = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", compressed));
    const hash = Buffer.from(sha256).toString("hex");
    yield* Effect.annotateCurrentSpan({ "bundle.bytes": compressed.byteLength });
    return {
      slug: config.slug,
      metadata: createBundledMetadata(path, config, hash),
      body: compressed,
    } satisfies BundledFunction;
  } finally {
    yield* fs.remove(outputDir, { recursive: true, force: true }).pipe(Effect.ignore);
  }
});

const listRemoteFunctions = Effect.fn("functions.deploy.listRemoteFunctions")(function* (
  api: ApiClient,
  projectRef: string,
  apiMaxRetries: Option.Option<number>,
) {
  return yield* Effect.gen(function* () {
    const response = yield* cappedRequest("listing functions", apiMaxRetries, (options) =>
      api
        .executeRaw(operationDefinitions.v1ListAllFunctions, { ref: projectRef }, options)
        .pipe(Effect.mapError((error) => mapTransportError("failed to list functions", error))),
    );
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (response.status === 200) {
      // A 200 whose body is not the expected JSON is an API-response problem,
      // not a transport failure — surface it via FunctionsApiStatusError so it
      // classifies as api_status rather than network.
      return yield* decodeFunctionListResponse(body).pipe(
        Effect.mapError(
          (error) =>
            new FunctionsApiStatusError({
              status: response.status,
              message: `failed to read functions list: ${error.message}`,
              decode: true,
            }),
        ),
      );
    }
    return yield* new FunctionsApiStatusError({
      status: response.status,
      message: `unexpected list functions status ${response.status}: ${body}`,
    });
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential(Duration.seconds(1)),
      times: cappedRetries(apiMaxRetries, 3),
      while: (error) =>
        !(error instanceof FunctionsApiStatusError) ||
        error.status >= 500 ||
        (error.status === 429 && Option.isNone(apiMaxRetries)),
    }),
  );
});

function headerValue(headers: Readonly<Record<string, string | undefined>>, name: string) {
  return headers[name.toLowerCase()] ?? headers[name];
}

function parseRateLimitDelay(value: string | undefined, now: number): number | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds)) {
    return Math.max(seconds, 0) * 1_000;
  }
  const timestamp = Date.parse(value);
  if (!Number.isNaN(timestamp)) {
    return Math.max(timestamp - now, 0);
  }
  return undefined;
}

function rateLimitDelayMillis(
  headers: Readonly<Record<string, string | undefined>>,
  attempt: number,
  now: number,
) {
  return (
    parseRateLimitDelay(headerValue(headers, "retry-after"), now) ??
    parseRateLimitDelay(headerValue(headers, "x-ratelimit-reset"), now) ??
    1_000 * 2 ** Math.min(attempt, 5)
  );
}

function rateLimitDelayText(milliseconds: number) {
  return `${Math.round(milliseconds / 1_000)}s`;
}

// The command's own 429 loop is the only retry layer.
const NO_CLIENT_RETRY = { retry: { maxRetries: 0 } } as const;

// `SUPABASE_API_MAX_RETRIES` caps a command loop without ever raising it.
const cappedRetries = (apiMaxRetries: Option.Option<number>, commandRetries: number) =>
  Math.min(
    Option.getOrElse(apiMaxRetries, () => commandRetries),
    commandRetries,
  );

interface RateLimitedResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

const rateLimitedRequest = Effect.fnUntraced(function* <R extends RateLimitedResponse, E>(
  action: string,
  apiMaxRetries: Option.Option<number>,
  request: () => Effect.Effect<R, E>,
) {
  const output = yield* Output;
  const maxRetries = cappedRetries(apiMaxRetries, DEPLOY_RATE_LIMIT_MAX_RETRIES);
  return yield* Effect.repeat(Effect.suspend(request), ($) =>
    $(Schedule.forever).pipe(
      Schedule.passthrough,
      Schedule.while(({ input, attempt }) => input.status === 429 && attempt <= maxRetries),
      Schedule.modifyDelay(({ input, attempt, now }) =>
        Effect.succeed(Duration.millis(rateLimitDelayMillis(input.headers, attempt - 1, now))),
      ),
      Schedule.tap(({ duration }) =>
        output.raw(
          `Rate limit exceeded while ${action}. Retrying in ${rateLimitDelayText(Duration.toMillis(duration))}.\n`,
          "stderr",
        ),
      ),
    ),
  );
});

// Once `SUPABASE_API_MAX_RETRIES` is set, 429s go through the capped loop that reads the rate-limit
// headers, and the client stays out so attempts don't multiply.
const cappedRequest = <R extends RateLimitedResponse, E>(
  action: string,
  apiMaxRetries: Option.Option<number>,
  request: (options?: typeof NO_CLIENT_RETRY) => Effect.Effect<R, E>,
) =>
  Option.isSome(apiMaxRetries)
    ? rateLimitedRequest(action, apiMaxRetries, () => request(NO_CLIENT_RETRY))
    : request();

const uploadFunctionSource = Effect.fn("functions.deploy.uploadFunctionSource")(function* (
  api: ApiClient,
  projectRef: string,
  sourceRoot: string,
  workdir: string,
  config: ResolvedDeployFunctionConfig,
  metadata: SourceDeployMetadata,
  bundleOnly: boolean,
  apiMaxRetries: Option.Option<number>,
) {
  const output = yield* Output;
  const files = yield* joinDetached(
    collectSourceDeployFiles(sourceRoot, workdir, config, metadata, (text) =>
      output.raw(text, "stderr"),
    ),
  ).pipe(
    Effect.catchDefect((defect) =>
      Effect.fail(
        defect instanceof Error ? defect : new FunctionDeployError({ message: String(defect) }),
      ),
    ),
  );
  const response = yield* rateLimitedRequest(
    `deploying function ${config.slug}`,
    apiMaxRetries,
    () =>
      api
        .executeRaw(
          operationDefinitions.v1DeployAFunction,
          {
            ref: projectRef,
            slug: config.slug,
            ...(bundleOnly ? { bundleOnly: true } : {}),
            body: {
              metadata,
              file: files,
            },
          },
          NO_CLIENT_RETRY,
        )
        .pipe(
          // Read the body as text (never failing) so the status check below wins:
          // a non-201 with a non-JSON body, or a 201 with malformed JSON, must
          // classify as a status/response problem — not fall through
          // `mapTransportError` as a network failure.
          Effect.map((raw) => ({
            status: raw.status,
            headers: raw.headers,
            body: raw.text.pipe(Effect.orElseSucceed(() => "")),
          })),
          Effect.mapError((error) => mapTransportError("failed to deploy function", error)),
        ),
  );
  const body = yield* response.body;
  if (response.status !== 201) {
    return yield* new FunctionsApiStatusError({
      status: response.status,
      message: `unexpected deploy status ${response.status}: ${markPlanGateLink(formatUnexpectedStatusBody(body), response.status, body)}`,
      ...planGateFromResponse(response.status, body),
    });
  }
  // A 201 whose body is not the expected JSON is an API-response problem, not a
  // transport failure — surface it via FunctionsApiStatusError so it classifies
  // as api_status rather than network.
  return yield* decodeDeployFunctionResponse(body).pipe(
    Effect.mapError(
      (error) =>
        new FunctionsApiStatusError({
          status: response.status,
          message: `failed to read deploy response: ${error.message}`,
          decode: true,
        }),
    ),
  );
});

function bulkUpdateStatus(
  slug: string,
  status: string,
): Effect.Effect<BulkUpdateFunction["status"], FunctionsApiStatusError> {
  switch (status) {
    case "ACTIVE":
    case "REMOVED":
    case "THROTTLED":
      return Effect.succeed(status);
    default:
      return Effect.fail(
        new FunctionsApiStatusError({
          status: 200,
          message: `failed to read function ${slug}: unexpected status ${status}`,
          decode: true,
        }),
      );
  }
}

const toBulkUpdateItem = Effect.fnUntraced(function* (
  remote: RemoteFunction | DeployFunctionResponse,
) {
  const status = yield* bulkUpdateStatus(remote.slug, remote.status);
  return {
    id: remote.id,
    slug: remote.slug,
    name: remote.name,
    status,
    version: remote.version,
    ...(remote.created_at === undefined ? {} : { created_at: remote.created_at }),
    ...(remote.verify_jwt == null ? {} : { verify_jwt: remote.verify_jwt }),
    ...(remote.import_map == null ? {} : { import_map: remote.import_map }),
    ...(remote.entrypoint_path == null ? {} : { entrypoint_path: remote.entrypoint_path }),
    ...(remote.import_map_path == null ? {} : { import_map_path: remote.import_map_path }),
    ...(remote.ezbr_sha256 == null ? {} : { ezbr_sha256: remote.ezbr_sha256 }),
  } satisfies BulkUpdateFunction;
});

const bulkUpdateRemoteFunctions = Effect.fn("functions.deploy.bulkUpdateFunctions")(function* (
  api: ApiClient,
  projectRef: string,
  functions: ReadonlyArray<BulkUpdateFunction>,
  apiMaxRetries: Option.Option<number>,
) {
  return yield* Effect.gen(function* () {
    const response = yield* rateLimitedRequest("bulk updating functions", apiMaxRetries, () =>
      api
        .executeRaw(
          operationDefinitions.v1BulkUpdateFunctions,
          {
            ref: projectRef,
            body: functions,
          },
          NO_CLIENT_RETRY,
        )
        .pipe(
          // Read the body as text (never failing) so the status check wins even
          // if the body cannot be read.
          Effect.map((raw) => ({
            status: raw.status,
            headers: raw.headers,
            body: raw.text.pipe(Effect.orElseSucceed(() => "")),
          })),
          Effect.mapError((error) => mapTransportError("failed to bulk update", error)),
        ),
    );
    const body = yield* response.body;
    if (response.status === 200) {
      return;
    }
    return yield* new FunctionsApiStatusError({
      status: response.status,
      message: `unexpected bulk update status ${response.status}: ${markPlanGateLink(body, response.status, body)}`,
      ...planGateFromResponse(response.status, body),
    });
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential(Duration.seconds(1)),
      times: cappedRetries(apiMaxRetries, 3),
      while: (error) => !(error instanceof FunctionsApiStatusError) || error.status >= 500,
    }),
  );
});

const upsertBundledFunction = Effect.fn("functions.deploy.upsertFunction")(function* (
  api: ApiClient,
  projectRef: string,
  bundled: BundledFunction,
  exists: boolean,
  apiMaxRetries: Option.Option<number>,
) {
  const retries = cappedRetries(apiMaxRetries, 3);
  const shouldUpdateRef = yield* Ref.make(exists);

  const upsert = Effect.gen(function* () {
    const shouldUpdate = yield* Ref.get(shouldUpdateRef);
    const action = shouldUpdate ? "update" : "create";
    const updateInput = {
      ref: projectRef,
      ...(bundled.metadata.verify_jwt === undefined
        ? {}
        : { verify_jwt: bundled.metadata.verify_jwt }),
      entrypoint_path: bundled.metadata.entrypoint_path,
      ...(bundled.metadata.import_map_path === undefined
        ? {}
        : { import_map_path: bundled.metadata.import_map_path }),
      ezbr_sha256: bundled.metadata.sha256,
      body: bundled.body,
    };
    const createInput = {
      ...updateInput,
      slug: bundled.slug,
      name: bundled.slug,
    };
    const response = yield* cappedRequest(
      `${shouldUpdate ? "updating" : "creating"} function ${bundled.slug}`,
      apiMaxRetries,
      (options) =>
        (shouldUpdate
          ? api.executeRaw(
              operationDefinitions.v1UpdateAFunction,
              { ...updateInput, function_slug: bundled.slug },
              options,
            )
          : api.executeRaw(operationDefinitions.v1CreateAFunction, createInput, options)
        ).pipe(
          Effect.mapError((error) => mapTransportError(`failed to ${action} function`, error)),
        ),
    );

    const expectedStatus = shouldUpdate ? 200 : 201;
    if (response.status === expectedStatus) {
      // A success status with a malformed / unexpected JSON body is an
      // API-response problem, not a transport failure — surface it via
      // FunctionsApiStatusError so it classifies as api_status not network.
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* decodeDeployFunctionResponse(body).pipe(
        Effect.mapError(
          (error) =>
            new FunctionsApiStatusError({
              status: response.status,
              message: `failed to read function response: ${error.message}`,
              decode: true,
            }),
        ),
      );
    }

    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (!shouldUpdate && body.includes("Duplicated function slug")) {
      yield* Ref.set(shouldUpdateRef, true);
    }
    return yield* new FunctionsApiStatusError({
      status: response.status,
      message: `unexpected ${action} function status ${response.status}: ${markPlanGateLink(body, response.status, body)}`,
      notFoundIsInvalidInput: yield* Ref.get(shouldUpdateRef),
      ...planGateFromResponse(response.status, body),
    });
  });

  return yield* upsert.pipe(
    Effect.retry({
      schedule: Schedule.exponential(Duration.millis(500)),
      // A duplicated create still becomes an update when no retries are allowed.
      times: Math.max(retries, 1),
      while: (error) =>
        Ref.get(shouldUpdateRef).pipe(
          Effect.map(
            (shouldUpdate) =>
              !(
                error instanceof FunctionsApiStatusError &&
                (error.decode === true || (Option.isSome(apiMaxRetries) && error.status === 429))
              ) &&
              (retries > 0 || shouldUpdate !== exists),
          ),
        ),
    }),
  );
});

const deleteRemoteFunction = Effect.fn("functions.deploy.deleteFunction")(function* (
  api: ApiClient,
  projectRef: string,
  slug: string,
) {
  const response = yield* api
    .executeRaw(operationDefinitions.v1DeleteAFunction, {
      ref: projectRef,
      function_slug: slug,
    })
    .pipe(Effect.mapError((error) => mapTransportError("failed to delete function", error)));

  if (response.status === 200 || response.status === 404) {
    return;
  }
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  return yield* new FunctionsApiStatusError({
    status: response.status,
    message: `unexpected delete function status ${response.status}: ${body}`,
  });
});

export const discoverFunctionSlugs = Effect.fn("functions.deploy.discoverSlugs")(function* (
  projectRoot: string,
  configDeclaredFunctions: Readonly<Record<string, ManifestFunctionConfig>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const functionsDir = path.join(projectRoot, SUPABASE_FUNCTIONS_DIR);
  const slugs: string[] = [];

  const entries = yield* fs.readDirectory(functionsDir).pipe(
    Effect.mapError(hostError(functionsDir)),
    Effect.catchIf(
      (error) => hasErrorCode(error, "ENOENT"),
      () => Effect.undefined,
    ),
  );
  if (entries !== undefined) {
    for (const slug of entries.sort((left, right) => left.localeCompare(right))) {
      const isDirectory = yield* fs.stat(path.join(functionsDir, slug)).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
      if (!isDirectory) {
        continue;
      }
      if (validateFunctionSlugMessage(slug) !== undefined) {
        continue;
      }
      const hasDefaultEntrypoint = yield* isFile(
        defaultFunctionEntrypoint(path, functionsDir, slug),
      );
      if (hasDefaultEntrypoint) {
        slugs.push(slug);
      }
    }
  }

  const configSlugs = yield* validateConfigFunctionSlugs(configDeclaredFunctions);
  return [...new Set([...slugs, ...configSlugs])];
});

const validateConfigFunctionSlugs = Effect.fnUntraced(function* (
  configFunctions: Readonly<Record<string, ManifestFunctionConfig>>,
) {
  const configSlugs = Object.keys(configFunctions).sort((left, right) => left.localeCompare(right));
  for (const slug of configSlugs) {
    yield* validateDeploySlug(slug);
  }
  return configSlugs;
});

export const resolveFunctionConfigs = Effect.fn("functions.deploy.resolveConfigs")(
  function* (input: {
    readonly slugs: ReadonlyArray<string>;
    readonly cwd: string;
    readonly projectRoot: string;
    readonly supabaseDir: string;
    readonly configFunctions: Readonly<Record<string, ManifestFunctionConfig>>;
    readonly configDeclaredFunctions: Readonly<Record<string, ManifestFunctionConfig>>;
    readonly rawConfigFunctions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly importMapOverride: Option.Option<string>;
    readonly noVerifyJwtOverride: Option.Option<boolean>;
    /** Skips the fallback-import-map warning, for a resolve whose result is discarded. */
    readonly quiet?: boolean;
    /** The loaded config file; absent reads as `config.toml`. */
    readonly configPath?: string | undefined;
  }) {
    const output = yield* Output;
    const path = yield* Path.Path;
    const functionsDir = path.join(input.projectRoot, SUPABASE_FUNCTIONS_DIR);
    const unsupportedImportMaps = new Map<string, string>();
    const seenFallbackImportMap = new Set<string>();
    const resolved: ResolvedDeployFunctionConfig[] = [];

    const fallbackImportMapPath = path.join(functionsDir, "import_map.json");
    const fallbackExists = yield* isFile(fallbackImportMapPath);

    const importMapOverride = Option.match(input.importMapOverride, {
      onNone: () => "",
      onSome: (pathname) => path.resolve(input.cwd, pathname),
    });

    for (const slug of input.slugs) {
      const configured = input.configFunctions[slug] ?? defaultManifestFunctionConfig;
      const override = input.configDeclaredFunctions[slug];
      const enabled = configured.enabled;
      const verifyJwt = Option.match(input.noVerifyJwtOverride, {
        onNone: () =>
          hasOwnKey(input.rawConfigFunctions[slug], "verify_jwt")
            ? configured.verify_jwt
            : undefined,
        onSome: (noVerifyJwt) => !noVerifyJwt,
      });

      const defaultEntrypoint = defaultFunctionEntrypoint(path, functionsDir, slug);
      const entrypoint =
        configured.entrypoint === undefined || configured.entrypoint.length === 0
          ? defaultEntrypoint
          : path.resolve(
              configured.entrypoint.startsWith(".") || !path.isAbsolute(configured.entrypoint)
                ? path.join(input.supabaseDir, configured.entrypoint)
                : configured.entrypoint,
            );

      let importMap = importMapOverride;
      if (importMap.length === 0) {
        let configuredImportMap = "";
        if (configured.import_map.length > 0) {
          configuredImportMap = path.resolve(
            configured.import_map.startsWith(".") || !path.isAbsolute(configured.import_map)
              ? path.join(input.supabaseDir, configured.import_map)
              : configured.import_map,
          );
        }

        if (
          configuredImportMap.length > 0 &&
          !(
            (override === undefined || override.import_map.length === 0) &&
            entrypoint !== defaultEntrypoint &&
            configuredImportMap === defaultFunctionImportMap(path, functionsDir, slug)
          )
        ) {
          importMap = configuredImportMap;
        } else {
          const functionDir = path.dirname(entrypoint);
          const denoJson = path.join(functionDir, "deno.json");
          const denoJsonc = path.join(functionDir, "deno.jsonc");
          const unsupportedImportMap = path.join(functionDir, "import_map.json");

          if (yield* isFile(denoJson)) {
            importMap = denoJson;
          } else if (yield* isFile(denoJsonc)) {
            importMap = denoJsonc;
          } else if (
            // An entrypoint directly under `functions/` shares its directory with the fallback map.
            unsupportedImportMap !== path.resolve(fallbackImportMapPath) &&
            (yield* isFile(unsupportedImportMap))
          ) {
            if (enabled) {
              unsupportedImportMaps.set(slug, unsupportedImportMap);
            }
          } else if (fallbackExists) {
            importMap = fallbackImportMapPath;
            seenFallbackImportMap.add(slug);
          }
        }
      }

      const staticFiles = configured.static_files.map((pathname) =>
        path.isAbsolute(pathname) ? pathname : path.join(input.supabaseDir, pathname),
      );

      resolved.push({
        slug,
        enabled,
        ...(verifyJwt === undefined ? {} : { verifyJwt }),
        entrypoint,
        importMap,
        staticFiles,
        env: configured.env,
      });
    }

    const [firstUnsupported] = unsupportedImportMaps;
    if (firstUnsupported !== undefined) {
      const [slug, importMapPath] = firstUnsupported;
      const relativePath = path
        .relative(input.supabaseDir, importMapPath)
        .split(path.sep)
        .join("/");
      const configPath = relativePath.startsWith("../") ? relativePath : `./${relativePath}`;
      return yield* new FunctionDeployError({
        message: `import_map.json in a function directory is no longer supported: ${[...unsupportedImportMaps.keys()].join(", ")}`,
        suggestion:
          input.configPath !== undefined && cliConfigFormatForPath(input.configPath) === "json"
            ? `Rename it to deno.json, or set \`functions.${slug}.import_map\` to \`"${configPath}"\` in ${configDisplayPath(path, input.projectRoot, input.configPath)} to keep the file.`
            : `Rename it to deno.json, or set functions.${slug}.import_map = "${configPath}" in config.toml to keep the file.`,
      });
    }

    if (seenFallbackImportMap.size > 0 && input.quiet !== true) {
      yield* output.raw(
        `WARNING: Functions using fallback import map: ${[...seenFallbackImportMap].join(", ")}\n`,
        "stderr",
      );
      yield* output.raw(
        `Please use recommended per function dependency declaration  ${IMPORT_MAP_GUIDE_URL}\n`,
        "stderr",
      );
    }

    return resolved;
  },
);

const deployViaApi = Effect.fn("functions.deploy.viaApi")(function* (
  projectRef: string,
  projectRoot: string,
  configs: ReadonlyArray<ResolvedDeployFunctionConfig>,
  api: ApiClient,
  jobs: number,
  apiMaxRetries: Option.Option<number>,
) {
  const output = yield* Output;
  const path = yield* Path.Path;
  yield* Effect.annotateCurrentSpan({ "function.count": configs.length, "deploy.jobs": jobs });

  // Uploaded file names and the server-recorded metadata paths are anchored at the workdir
  // (`projectRoot`), not at `sourceRoot`. The import-walk boundary (which files may be uploaded
  // at all) is intentionally wider, extending to the nearest git root, so files outside the
  // workdir but inside a monorepo can still deploy — those upload with `../`-relative names.
  const sourceRoot = yield* resolveFunctionsSourceRoot(projectRoot);
  const enabled = configs.filter((config) => config.enabled);
  for (const skipped of configs.filter((config) => !config.enabled)) {
    yield* output.raw(`Skipping disabled Function: ${skipped.slug}\n`, "stderr");
  }

  if (enabled.length === 0) {
    return yield* new NoFunctionsToDeployError({ message: "All Functions are up to date." });
  }

  const remoteBySlug = enabled.some((config) => config.verifyJwt === undefined)
    ? new Map(
        (yield* listRemoteFunctions(api, projectRef, apiMaxRetries)).map((fn) => [fn.slug, fn]),
      )
    : new Map<string, RemoteFunction>();

  const [singleConfig] = enabled;
  if (enabled.length === 1 && singleConfig !== undefined) {
    yield* uploadFunctionSource(
      api,
      projectRef,
      sourceRoot,
      projectRoot,
      singleConfig,
      createSourceMetadata(path, projectRoot, singleConfig, remoteBySlug.get(singleConfig.slug)),
      false,
      apiMaxRetries,
    );
    return;
  }

  // Each bundleOnly upload writes the bundle and bumps the remote version without persisting
  // metadata, which only the final bulk update does. Failing fast on the first upload error
  // strands that metadata remotely and makes every later deploy conflict, so run every upload to
  // completion, always persist what succeeded, then report the errors.
  const results = yield* Effect.forEach(
    enabled,
    (config) =>
      Effect.gen(function* () {
        yield* output.raw(`Deploying Function: ${config.slug}\n`, "stderr");
        return yield* toBulkUpdateItem(
          yield* uploadFunctionSource(
            api,
            projectRef,
            sourceRoot,
            projectRoot,
            config,
            createSourceMetadata(path, projectRoot, config, remoteBySlug.get(config.slug)),
            true,
            apiMaxRetries,
          ),
        );
      }).pipe(
        Effect.map((value) => ({ success: true as const, value })),
        Effect.catch((error) => Effect.succeed({ success: false as const, error })),
      ),
    { concurrency: jobs },
  );

  const deployed: BulkUpdateFunction[] = [];
  const messages: string[] = [];
  const causes: Array<Extract<(typeof results)[number], { readonly success: false }>["error"]> = [];
  for (const result of results) {
    if (result.success) {
      deployed.push(result.value);
    } else {
      messages.push(result.error.message);
      causes.push(result.error);
    }
  }

  if (deployed.length === 0) {
    return yield* Effect.fail(new FunctionsDeployFailedError(causes, messages.join("\n")));
  }

  const updated = yield* bulkUpdateRemoteFunctions(api, projectRef, deployed, apiMaxRetries).pipe(
    Effect.map(() => ({ success: true as const })),
    Effect.catch((error) => Effect.succeed({ success: false as const, error })),
  );
  if (!updated.success) {
    messages.push(updated.error.message);
    causes.push(updated.error);
  }
  if (messages.length > 0) {
    return yield* Effect.fail(new FunctionsDeployFailedError(causes, messages.join("\n")));
  }
});

interface DeployViaDockerOptions {
  readonly projectId: string;
  readonly projectRef: string;
  readonly edgeRuntimeVersion: string;
  readonly functionsDir: string;
  readonly configs: ReadonlyArray<ResolvedDeployFunctionConfig>;
  readonly api: ApiClient;
  readonly apiMaxRetries: Option.Option<number>;
  /** Already resolved (explicit flag > `SUPABASE_NETWORK_ID` > generated) — see the caller. */
  readonly networkMode: string;
  readonly verbose?: boolean;
  readonly styleEmphasis?: (text: string) => string;
  readonly projectEnvValues?: Readonly<Record<string, string>>;
}

const deployViaDocker = Effect.fn("functions.deploy.viaDocker")(function* (
  options: DeployViaDockerOptions,
) {
  const {
    projectId,
    projectRef,
    edgeRuntimeVersion,
    functionsDir,
    configs,
    api,
    apiMaxRetries,
    networkMode,
    verbose = false,
    styleEmphasis = (text: string) => text,
    projectEnvValues,
  } = options;
  const output = yield* Output;
  yield* Effect.annotateCurrentSpan({ "function.count": configs.length });
  const remoteFunctions = yield* listRemoteFunctions(api, projectRef, apiMaxRetries);

  const remoteBySlug = new Map(remoteFunctions.map((fn) => [fn.slug, fn]));
  const changed: BulkUpdateFunction[] = [];

  for (const config of configs) {
    if (!config.enabled) {
      yield* output.raw(`Skipping disabled Function: ${config.slug}\n`, "stderr");
      continue;
    }

    const bundled = yield* bundleFunctionWithDocker({
      projectId,
      edgeRuntimeVersion,
      functionsDir,
      config,
      networkMode,
      verbose,
      styleEmphasis,
      projectEnvValues,
    });
    const current = remoteBySlug.get(config.slug);
    if (
      current?.ezbr_sha256 === bundled.metadata.sha256 &&
      (bundled.metadata.verify_jwt === undefined ||
        current.verify_jwt === bundled.metadata.verify_jwt)
    ) {
      yield* output.raw(`No change found in Function: ${config.slug}\n`, "stderr");
      continue;
    }

    yield* output.raw(
      `Deploying Function: ${config.slug} (script size: ${humanSize(bundled.body.byteLength)})\n`,
      "stderr",
    );
    changed.push(
      yield* toBulkUpdateItem(
        yield* upsertBundledFunction(
          api,
          projectRef,
          bundled,
          current !== undefined,
          apiMaxRetries,
        ),
      ),
    );
  }

  if (changed.length > 1) {
    yield* bulkUpdateRemoteFunctions(api, projectRef, changed, apiMaxRetries);
  }
});

const findPruneCandidates = Effect.fn("functions.deploy.pruneCandidates")(function* (
  projectRef: string,
  configs: ReadonlyArray<ResolvedDeployFunctionConfig>,
  api: ApiClient,
  apiMaxRetries: Option.Option<number>,
) {
  const remoteFunctions = yield* listRemoteFunctions(api, projectRef, apiMaxRetries);
  const localSlugs = new Set(configs.map((config) => config.slug));
  return remoteFunctions
    .filter((remote) => remote.status !== "REMOVED" && !localSlugs.has(remote.slug))
    .map((remote) => remote.slug);
});

const pruneFunctions = Effect.fn("functions.deploy.prune")(function* (
  projectRef: string,
  toDelete: ReadonlyArray<string>,
  api: ApiClient,
) {
  const output = yield* Output;
  if (toDelete.length === 0) {
    yield* output.raw("No Functions to prune.\n", "stderr");
    return;
  }

  for (const slug of toDelete) {
    yield* output.raw(`Deleting Function: ${slug}\n`, "stderr");
    yield* deleteRemoteFunction(api, projectRef, slug);
  }
});

const functionCount = (count: number) => `${count} ${count === 1 ? "Function" : "Functions"}`;

const requireDeployConsent = (toDeploy: ReadonlyArray<string>, toPrune: ReadonlyArray<string>) =>
  requireHostedMutationConsent({
    action: [
      ...(toDeploy.length > 0 ? [`Deploy ${functionCount(toDeploy.length)}`] : []),
      ...(toPrune.length > 0
        ? [
            `${toDeploy.length > 0 ? "delete" : "Delete"} ${functionCount(toPrune.length)} with --prune`,
          ]
        : []),
    ].join(" and "),
    details: [
      ...(toDeploy.length > 0
        ? ["Functions to deploy:", ...toDeploy.map((slug) => ` • ${slug}`)]
        : []),
      ...(toPrune.length > 0
        ? ["Functions to delete (not found locally):", ...toPrune.map((slug) => ` • ${slug}`)]
        : []),
    ],
  });

export const validateDeployInputs = Effect.fnUntraced(function* (
  flags: FunctionsDeployFlags,
  rawArgs: ReadonlyArray<string>,
) {
  const commandPath = ["functions", "deploy"] as const;
  // Presence-based (true for `--use-api=false`, not just bare `--use-api`) — used only for
  // the mutual-exclusivity check below. Behavior branches (bundler routing, --jobs guard) key
  // off the resolved `flags.useApi` value instead.
  const explicitUseApi = hasExplicitLongFlag(rawArgs, commandPath, "use-api");
  const explicitUseDocker = hasExplicitLongFlag(rawArgs, commandPath, "use-docker");
  const explicitLegacyBundle = hasExplicitLongFlag(rawArgs, commandPath, "legacy-bundle");

  const changedModes = [
    explicitUseApi ? "use-api" : undefined,
    explicitUseDocker ? "use-docker" : undefined,
    explicitLegacyBundle ? "legacy-bundle" : undefined,
  ].filter((flag): flag is string => flag !== undefined);

  if (changedModes.length > 1) {
    return yield* new ConflictingFunctionDeployFlagsError({
      message: mutuallyExclusiveFlagsMessage(FUNCTIONS_DEPLOY_BUNDLER_MUTEX_GROUP, changedModes),
    });
  }

  // `--use-api=false` alone must not force the API path — it should fall through to whatever
  // `--use-docker`/`--legacy-bundle` already resolved to.
  const useLocalBundler = !flags.useApi && (flags.useDocker || flags.legacyBundle);
  const configuredJobs = Option.getOrElse(flags.jobs, () => 1);
  const jobs = configuredJobs === 0 ? 1 : configuredJobs;
  // Keyed on the resolved `--use-api` value alone, not on whether local bundling
  // (Docker/legacy-bundle) is in play.
  if (!flags.useApi && jobs > 1) {
    return yield* new FunctionDeployError({
      message: "--jobs must be used together with --use-api",
    });
  }

  return { useLocalBundler, jobs };
});

export const deployFunctions = Effect.fn("functions.deploy.sources")(function* (
  flags: FunctionsDeployFlags,
  dependencies: DeployFunctionsDependencies,
  { useLocalBundler, jobs }: Effect.Success<ReturnType<typeof validateDeployInputs>>,
) {
  const output = yield* Output;
  const path = yield* Path.Path;
  const styleEmphasis = dependencies.styleEmphasis ?? ((text: string) => text);
  const { projectRef } = dependencies;
  // `@supabase/config` merges the matching `[remotes.*]` block over the base config, so this
  // already reflects any remote function/edge_runtime overrides, through the same
  // `Config.Validate`/dotenv/env-override pipeline `start`/`stop`/`status` use (see
  // `functions-config.ts`). Must precede the slug-validation loop below, so an invalid
  // `config.toml` is reported ahead of a malformed slug when both are wrong.
  const context = yield* loadFunctionsCliConfig({
    projectRoot: dependencies.projectRoot,
    projectRef,
    localConfigLoader: dependencies.localConfigLoader,
  });

  if (flags.functionNames.length > 0) {
    for (const slug of flags.functionNames) {
      yield* validateDeploySlug(slug);
    }
  }

  const noVerifyJwtOverride = explicitBooleanFlag(
    dependencies.rawArgs,
    ["functions", "deploy"],
    "no-verify-jwt",
    flags.noVerifyJwt,
  );
  // `--debug=false` must resolve to `false` — a plain presence check would get that backwards
  // (same rule as `download.ts`'s own `--debug` read).
  const debugEnabled = explicitBooleanLongFlag(dependencies.rawArgs, "debug") ?? false;
  const deployConfig = context.loaded.config;
  const edgeRuntimeVersion = yield* resolveEdgeRuntimeVersion(
    context.denoVersion,
    dependencies.edgeRuntimeVersion,
  );
  const configFunctions = yield* inferFunctionsManifest({
    cwd: dependencies.projectRoot,
    config: deployConfig,
    // The resolved config never searches ancestors, so manifest inference must not either.
    search: false,
  });
  const configDeclaredFunctions = deployConfig.functions;
  const rawConfigFunctions = rawFunctionConfigRecord(context.loaded.document);
  yield* validateConfigFunctionSlugs(configDeclaredFunctions);
  const slugs =
    flags.functionNames.length > 0
      ? [...flags.functionNames]
      : yield* discoverFunctionSlugs(dependencies.projectRoot, configDeclaredFunctions);

  if (slugs.length === 0) {
    return yield* new NoFunctionsToDeployError({
      // Styling is text-mode only: in `--output-format json`/`stream-json` this message
      // lands in the structured error payload, which must stay free of ANSI escapes.
      message: `No Functions specified or found in ${
        output.format === "text" ? styleEmphasis(SUPABASE_FUNCTIONS_DIR) : SUPABASE_FUNCTIONS_DIR
      }`,
    });
  }

  const uniqueSlugs = [...new Set(slugs)];
  const configs = yield* resolveFunctionConfigs({
    slugs: uniqueSlugs,
    cwd: dependencies.flagCwd,
    projectRoot: dependencies.projectRoot,
    supabaseDir: dependencies.supabaseDir,
    configFunctions,
    configDeclaredFunctions,
    rawConfigFunctions,
    importMapOverride: flags.importMap,
    noVerifyJwtOverride,
    configPath: context.configPath,
  });
  const toDeploy = configs.filter((config) => config.enabled).map((config) => config.slug);
  const toPrune = flags.prune
    ? yield* findPruneCandidates(projectRef, configs, dependencies.api, dependencies.apiMaxRetries)
    : [];
  if (toDeploy.length > 0 || toPrune.length > 0) {
    yield* requireDeployConsent(toDeploy, toPrune);
  }

  const deployWithApi = deployViaApi(
    projectRef,
    dependencies.projectRoot,
    configs,
    dependencies.api,
    jobs,
    dependencies.apiMaxRetries,
  ).pipe(
    Effect.as(Option.none<string>()),
    Effect.catchIf(
      (error): error is NoFunctionsToDeployError => error instanceof NoFunctionsToDeployError,
      (error) => Effect.succeedSome(error.message),
    ),
  );

  const styleWarning = dependencies.styleWarning ?? ((text: string) => text);
  const nothingToDeployMessage = useLocalBundler
    ? yield* Effect.gen(function* () {
        if (!(yield* isDockerRunning())) {
          yield* output.raw(`${styleWarning("WARNING:")} Docker is not running\n`, "stderr");
          return yield* deployWithApi;
        }

        // `lastExplicitLongFlagValue` preserves the "explicitly cleared" vs "never touched"
        // distinction `resolveDockerNetworkMode` needs — see that function's own doc comment.
        const networkMode = resolveDockerNetworkMode({
          explicit: lastExplicitLongFlagValue(dependencies.rawArgs, [], "network-id"),
          envNetworkId: yield* supabaseEnvStringWithProjectFallback(
            "SUPABASE_NETWORK_ID",
            context.projectEnvValues,
          ),
          projectId: context.projectId,
        });
        yield* deployViaDocker({
          projectId: context.projectId,
          projectRef,
          edgeRuntimeVersion,
          functionsDir: path.join(dependencies.projectRoot, SUPABASE_FUNCTIONS_DIR),
          configs,
          api: dependencies.api,
          apiMaxRetries: dependencies.apiMaxRetries,
          networkMode,
          verbose: debugEnabled,
          styleEmphasis,
          projectEnvValues: context.projectEnvValues,
        });
        return Option.none<string>();
      })
    : yield* deployWithApi;

  yield* dependencies.onUploadComplete?.(slugs, nothingToDeployMessage) ?? Effect.void;

  if (flags.prune) {
    yield* pruneFunctions(projectRef, toPrune, dependencies.api);
  }

  return { uniqueSlugs, nothingToDeployMessage };
});
