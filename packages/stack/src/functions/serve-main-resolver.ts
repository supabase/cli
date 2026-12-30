import { Clock, Data, Effect, Hash, Option, Schema } from "effect";
import { dirname, join } from "./serve-main-deps.ts";

interface FunctionOverride {
  readonly enabled?: boolean;
  readonly verifyJWT?: boolean;
  readonly verify_jwt?: boolean;
  readonly entrypointPath?: string;
  readonly entrypoint?: string;
  readonly importMapPath?: string;
  readonly import_map?: string;
  /** Reserved `$default` field: path relative to the shared functions root. */
  readonly importMapRoot?: string;
  readonly import_map_root?: string;
  readonly staticFiles?: ReadonlyArray<string>;
  readonly static_files?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}

/** Persisted per-function overrides plus the reserved global defaults entry. */
export type FunctionOverrides = Readonly<Record<string, FunctionOverride>>;

export interface FunctionConfig {
  readonly entrypointPath: string;
  readonly importMapPath: string;
  /**
   * Whether Edge Runtime already loads `importMapPath` as the Deno config it discovers from the
   * entrypoint. Passing it as a plain import map would drop config semantics such as `jsr:` subpath
   * expansion.
   */
  readonly importMapDiscoveredByRuntime: boolean;
  readonly staticFiles: ReadonlyArray<string>;
  readonly verifyJWT: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

interface FunctionFileInfo {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  /** Byte size and modification time, read by `sourceTreeVersion` to notice an edit. */
  readonly size?: number;
  readonly modifiedAtMs?: number;
}

/** The tiny filesystem surface needed by request-time function discovery. */
export interface FunctionFileSystem {
  readonly lstat: (
    path: string,
    mode?: "sync" | "async",
  ) => Effect.Effect<FunctionFileInfo, FunctionFileSystemError>;
  readonly realPath: (path: string) => Effect.Effect<string, FunctionFileSystemError>;
  readonly readDirectory: (
    path: string,
  ) => Effect.Effect<ReadonlyArray<string>, FunctionFileSystemError>;
  readonly readTextFile: (path: string) => Effect.Effect<string, FunctionFileSystemError>;
}

const slugPattern = /^[A-Za-z0-9_-]+$/u;
const globPattern = /[*?[{]/u;

const contained = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(`${root.replace(/\/+$/u, "")}/`);

export class FunctionFileSystemError extends Data.TaggedError("FunctionFileSystemError")<{
  readonly cause: unknown;
}> {}
const optionalInfo = (
  fs: FunctionFileSystem,
  path: string,
): Effect.Effect<FunctionFileInfo | undefined> =>
  fs.lstat(path).pipe(Effect.catch(() => Effect.undefined));

const safeRealPath = (
  fs: FunctionFileSystem,
  root: string,
  candidate: string,
): Effect.Effect<boolean> =>
  Effect.all([fs.realPath(root), fs.realPath(candidate)], {
    concurrency: 2,
  }).pipe(
    Effect.map(([canonicalRoot, canonicalCandidate]) =>
      contained(canonicalRoot, canonicalCandidate),
    ),
    Effect.orElseSucceed(() => false),
  );

const rejectSymlinkDescendants = (
  fs: FunctionFileSystem,
  root: string,
  directory: string,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const info = yield* optionalInfo(fs, directory);
    if (info === undefined) return true;
    if (info.isSymbolicLink || !(yield* safeRealPath(fs, root, directory))) return false;
    if (!info.isDirectory) return true;
    const children = yield* fs.readDirectory(directory).pipe(Effect.catch(() => Effect.undefined));
    if (children === undefined) return false;
    for (const child of children) {
      if (!(yield* rejectSymlinkDescendants(fs, root, join(directory, child)))) return false;
    }
    return true;
  });

const relativePath = (base: string, value: string): string =>
  value.length === 0 ? "" : value.startsWith("/") ? value : join(base, value);

const denoConfigNames = ["deno.json", "deno.jsonc"];

/** Whether a path names a Deno config file rather than a plain import map. */
export const isDenoConfigPath = (path: string): boolean =>
  denoConfigNames.includes(path.slice(path.lastIndexOf("/") + 1));

/** Mirrors Deno's nearest-config lookup from the entrypoint directory, bounded by `filesRoot`. */
const nearestDenoConfig = (
  fs: FunctionFileSystem,
  filesRoot: string,
  entrypointPath: string,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    // Edge Runtime receives the entrypoint as a file URL, which resolves `..` segments.
    let directory = dirname(join(entrypointPath));
    while (contained(filesRoot, directory)) {
      for (const name of denoConfigNames) {
        const candidate = join(directory, name);
        const info = yield* optionalInfo(fs, candidate);
        if (info !== undefined) return info.isFile && !info.isSymbolicLink ? candidate : undefined;
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return undefined;
  });

const samePath = (fs: FunctionFileSystem, left: string, right: string): Effect.Effect<boolean> =>
  Effect.all([fs.realPath(left), fs.realPath(right)], { concurrency: 2 }).pipe(
    Effect.map(([canonicalLeft, canonicalRight]) => canonicalLeft === canonicalRight),
    Effect.orElseSucceed(() => false),
  );

/** Resolves one request's persisted override/default against the live functions tree. */
export const resolveFunctionConfig = Effect.fn("Functions.resolveFunctionConfig")(
  function* (options: {
    readonly root: string;
    readonly filesRoot?: string;
    readonly slug: string;
    readonly overrides: FunctionOverrides;
    readonly fs: FunctionFileSystem;
  }) {
    const { root, slug, overrides, fs } = options;
    if (!root.startsWith("/") || !slugPattern.test(slug) || slug === "_shared") return undefined;
    const rootInfo = yield* optionalInfo(fs, root);
    // The configured functions root itself may be a symlink; descendants remain
    // subject to canonical containment and entrypoint symlink rejection below.
    if (rootInfo === undefined) return undefined;
    const canonicalRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => ""));
    if (!canonicalRoot.startsWith("/")) return undefined;
    const canonicalInfo = yield* optionalInfo(fs, canonicalRoot);
    if (canonicalInfo === undefined || !canonicalInfo.isDirectory) return undefined;
    const filesRoot =
      options.filesRoot === undefined
        ? canonicalRoot
        : yield* fs.realPath(options.filesRoot).pipe(Effect.orElseSucceed(() => ""));
    if (!filesRoot.startsWith("/") || !contained(filesRoot, canonicalRoot)) return undefined;
    const globalDefaults = overrides.$default;
    const functionOverride = overrides[slug];
    // `$default` cannot be a function slug (the slug schema only accepts letters, digits, `_`,
    // and `-`), so it's a collision-free global default; the per-function override is spread
    // last so it always wins.
    const override = {
      ...globalDefaults,
      ...functionOverride,
    };
    if (override.enabled === false) return undefined;
    const functionDirectory = join(canonicalRoot, slug);
    const rawEntrypoint =
      override?.entrypointPath && override.entrypointPath.length > 0
        ? override.entrypointPath
        : override.entrypoint && override.entrypoint.length > 0
          ? override.entrypoint
          : "index.ts";
    if (!rawEntrypoint.startsWith("/")) {
      const directoryInfo = yield* optionalInfo(fs, functionDirectory);
      if (directoryInfo === undefined || !directoryInfo.isDirectory) return undefined;
      if (!(yield* safeRealPath(fs, canonicalRoot, functionDirectory))) return undefined;
    }
    const entrypointPath = relativePath(functionDirectory, rawEntrypoint);
    if (!(yield* safeRealPath(fs, filesRoot, entrypointPath))) return undefined;
    const entrypointInfo = yield* optionalInfo(fs, entrypointPath);
    if (entrypointInfo === undefined || !entrypointInfo.isFile || entrypointInfo.isSymbolicLink)
      return undefined;

    // Per-function import maps are relative to that function's directory; the reserved global
    // default is root-relative, so one shared map is reused by every slug.
    const functionImportMap = functionOverride?.importMapPath ?? functionOverride?.import_map;
    const globalImportMap = globalDefaults?.importMapRoot ?? globalDefaults?.import_map_root;
    let importMapPath =
      functionImportMap !== undefined
        ? relativePath(functionDirectory, functionImportMap)
        : globalImportMap !== undefined
          ? relativePath(canonicalRoot, globalImportMap)
          : relativePath(functionDirectory, "");
    if (importMapPath.length > 0) {
      if (!(yield* safeRealPath(fs, filesRoot, importMapPath))) return undefined;
      const info = yield* optionalInfo(fs, importMapPath);
      if (info === undefined || !info.isFile || info.isSymbolicLink) return undefined;
    } else {
      for (const candidate of denoConfigNames) {
        const path = join(functionDirectory, candidate);
        const info = yield* optionalInfo(fs, path);
        if (info !== undefined) {
          if (!info.isFile || info.isSymbolicLink || !(yield* safeRealPath(fs, filesRoot, path)))
            return undefined;
          importMapPath = path;
          break;
        }
      }
    }
    const discoveredDenoConfig =
      importMapPath.length === 0
        ? undefined
        : yield* nearestDenoConfig(fs, filesRoot, entrypointPath);
    const importMapDiscoveredByRuntime =
      discoveredDenoConfig !== undefined &&
      (yield* samePath(fs, discoveredDenoConfig, importMapPath));

    const staticFiles = (override.staticFiles ?? override.static_files ?? []).map((pattern) =>
      relativePath(functionDirectory, pattern),
    );
    for (const pattern of staticFiles) {
      if (!contained(filesRoot, pattern)) return undefined;
      const wildcardIndex = pattern.search(globPattern);
      const prefix = wildcardIndex < 0 ? pattern : pattern.slice(0, wildcardIndex);
      const searchRoot =
        wildcardIndex < 0
          ? dirname(pattern)
          : prefix.slice(0, Math.max(0, prefix.lastIndexOf("/"))) || canonicalRoot;
      if (!(yield* rejectSymlinkDescendants(fs, filesRoot, searchRoot))) return undefined;
      if (!globPattern.test(pattern)) {
        const info = yield* optionalInfo(fs, pattern);
        if (
          info !== undefined &&
          (!(yield* safeRealPath(fs, filesRoot, pattern)) || info.isSymbolicLink)
        )
          return undefined;
      }
    }

    return {
      entrypointPath,
      importMapPath,
      importMapDiscoveredByRuntime,
      staticFiles,
      verifyJWT: override.verifyJWT ?? override.verify_jwt ?? true,
      env: { ...globalDefaults?.env, ...functionOverride?.env },
    };
  },
);

const packageJsonPathFor = (config: FunctionConfig): string =>
  join(dirname(config.entrypointPath), "package.json");

/** Gives dynamically discovered functions stable, distinct Edge Runtime worker identities. */
export const createWorkerServicePathResolver = (makeTempDirectory: () => string) => {
  const sourceOwners = new Map<string, string>();
  const assigned = new Map<string, string>();
  return (slug: string, config: FunctionConfig): string => {
    const existing = assigned.get(slug);
    if (existing !== undefined) return existing;
    const sourcePath = dirname(config.entrypointPath);
    const owner = sourceOwners.get(sourcePath);
    const servicePath = owner === undefined || owner === slug ? sourcePath : makeTempDirectory();
    if (owner === undefined) sourceOwners.set(sourcePath, slug);
    assigned.set(slug, servicePath);
    return servicePath;
  };
};

const untrackedDirectories = new Set(["node_modules", ".git"]);
const projectConfigNames = [...denoConfigNames, "deno.lock", "package.json"];
const ImportMapDocument = Schema.fromJsonString(
  Schema.Struct({
    imports: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    scopes: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    ),
    importMap: Schema.optionalKey(Schema.String),
  }),
);
/* Deno configs allow comments, trailing commas and any whitespace; strings keep what they hold. */
const asStrictJson = (text: string): string =>
  text
    .replace(
      /"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|\/\/[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|[^\S \t\n\r]|\u0085/gu,
      (match) => (match.startsWith('"') ? match : " "),
    )
    .replace(/"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|,(?=\s*[\]}])/gu, (match) =>
      match.startsWith('"') ? match : " ",
    );

const localPath = (value: string): string => value.replace(/^file:\/\/(?:localhost(?=\/))?/u, "");

/**
 * Hashes the path, size and modification time of every file a function's worker can load: the
 * functions root, the function's own directory, the Deno and npm configs from the function's
 * directory up to `filesRoot`, the local paths that its import map and nearest Deno config map
 * to, and its static files. Symlinks are followed while they stay inside `filesRoot`;
 * `node_modules` is skipped. Fails when a directory or an import map cannot be read, so a caller
 * never mistakes an unreadable tree for an unchanged one.
 */
export const sourceTreeVersion = Effect.fn("Functions.sourceTreeVersion")(function* (options: {
  readonly root: string;
  readonly filesRoot: string;
  readonly config: FunctionConfig;
  readonly fs: FunctionFileSystem;
}) {
  const filesRoot = yield* options.fs
    .realPath(options.filesRoot)
    .pipe(Effect.orElseSucceed(() => options.filesRoot));
  const files: string[] = [];
  const record = (path: string, info: FunctionFileInfo) =>
    files.push(`${path}\n${info.size ?? ""}\n${info.modifiedAtMs ?? ""}`);
  const functionDirectory = dirname(join(options.config.entrypointPath));
  const pending = [
    ...((yield* optionalInfo(options.fs, options.root)) === undefined ? [] : [options.root]),
    ...(contained(options.root, functionDirectory) ? [] : [functionDirectory]),
  ];
  /* Follows a path to its canonical target while it stays inside `filesRoot` and out of `node_modules`. */
  const follow = Effect.fnUntraced(function* (path: string) {
    const target = yield* options.fs.realPath(path).pipe(Effect.orElseSucceed(() => ""));
    const tracked =
      contained(filesRoot, target) &&
      !target
        .slice(filesRoot.length)
        .split("/")
        .some((segment) => untrackedDirectories.has(segment));
    /* The link's own target is hashed, so pointing it somewhere else is an edit. */
    files.push(`${path}\n${target}`);
    return { target, info: tracked ? yield* optionalInfo(options.fs, target) : undefined };
  });

  let directory = yield* options.fs
    .realPath(functionDirectory)
    .pipe(Effect.orElseSucceed(() => functionDirectory));
  while (contained(filesRoot, directory)) {
    for (const name of projectConfigNames) {
      const info = yield* optionalInfo(options.fs, join(directory, name));
      if (info?.isFile) record(join(directory, name), info);
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  /* Only the maps Edge Runtime loads for this function: its import map and its nearest Deno config,
     once when both are the same path. Other spellings stay apart, since a symlinked `..` can name another file. */
  const nearest = yield* nearestDenoConfig(options.fs, filesRoot, options.config.entrypointPath);
  const importMaps = [...new Set([options.config.importMapPath, nearest ?? ""])].filter(
    (path) => path.length > 0,
  );
  for (let index = 0; index < importMaps.length; index++) {
    const path = importMaps[index] ?? "";
    /* Contained and stat'ed at its target; its relative entries still resolve from `path`, as in Deno. */
    const canonical = yield* options.fs.realPath(path).pipe(Effect.orElseSucceed(() => ""));
    const info = contained(filesRoot, canonical)
      ? yield* optionalInfo(options.fs, canonical)
      : undefined;
    if (!info?.isFile) continue;
    record(path, info);
    const document = yield* options.fs
      .readTextFile(path)
      .pipe(
        Effect.flatMap((text) =>
          Schema.decodeEffect(ImportMapDocument)(asStrictJson(text)).pipe(Effect.option),
        ),
      );
    if (Option.isNone(document)) continue;
    const { imports = {}, scopes = {}, importMap } = document.value;
    /* Only the Deno config Edge Runtime discovers can reference another import map. */
    if (importMap !== undefined && path === nearest) {
      const nested = relativePath(dirname(path), localPath(importMap));
      if (!importMaps.includes(nested)) importMaps.push(nested);
    }
    for (const value of [imports, ...Object.values(scopes)].flatMap((map) => Object.values(map))) {
      if (value === null) continue;
      const local = localPath(value);
      if (!/^\.{0,2}\//u.test(local)) continue;
      const { target, info: targetInfo } = yield* follow(relativePath(dirname(path), local));
      if (targetInfo?.isDirectory) pending.push(target);
      else if (targetInfo !== undefined) record(target, targetInfo);
    }
  }

  /* Static files are bundled into the worker when it boots. */
  for (const pattern of options.config.staticFiles) {
    const wildcardIndex = pattern.search(globPattern);
    const path =
      wildcardIndex < 0
        ? pattern
        : pattern.slice(0, Math.max(0, pattern.lastIndexOf("/", wildcardIndex)));
    const info = path.length === 0 ? undefined : yield* optionalInfo(options.fs, path);
    if (info?.isDirectory) pending.push(path);
    else if (info?.isFile) record(path, info);
  }

  const walked = new Set<string>();
  let stats = 0;
  let blockedMs = 0;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (walked.has(next)) continue;
    walked.add(next);
    for (const child of yield* options.fs.readDirectory(next)) {
      if (untrackedDirectories.has(child)) continue;
      const path = join(next, child);
      /* An awaited stat is about ten times slower, so one in 32 is enough to let other requests run.
         On a slow mount, where blocking costs over 1 ms per 32, the rest of the walk is awaited. */
      const slow = blockedMs > 2;
      const mode = slow || stats++ % 32 === 0 ? "async" : "sync";
      const started = yield* Clock.currentTimeMillis;
      const info = yield* options.fs.lstat(path, mode);
      if (mode === "sync") blockedMs += (yield* Clock.currentTimeMillis) - started;
      else if (!slow) blockedMs = Math.max(0, blockedMs - 1);
      if (info.isDirectory) pending.push(path);
      else if (!info.isSymbolicLink) record(path, info);
      else {
        const { target, info: targetInfo } = yield* follow(path);
        if (targetInfo?.isDirectory) pending.push(target);
        else if (targetInfo !== undefined) record(path, targetInfo);
      }
    }
  }
  return (Hash.string(files.sort().join("\n")) >>> 0).toString(36);
});

/** Checks package discovery without allowing a package.json symlink to leave the root. */
export const packageJsonContainedFor = Effect.fn("Functions.packageJsonContainedFor")(
  function* (options: {
    readonly root: string;
    readonly config: FunctionConfig;
    readonly fs: FunctionFileSystem;
  }) {
    if (!options.root.startsWith("/")) return false;
    const rootInfo = yield* optionalInfo(options.fs, options.root);
    if (rootInfo === undefined || (!rootInfo.isDirectory && !rootInfo.isSymbolicLink)) return false;
    const canonicalRoot = yield* options.fs
      .realPath(options.root)
      .pipe(Effect.orElseSucceed(() => ""));
    if (!canonicalRoot.startsWith("/")) return false;
    const canonicalInfo = yield* optionalInfo(options.fs, canonicalRoot);
    if (canonicalInfo === undefined || !canonicalInfo.isDirectory) return false;
    const packagePath = packageJsonPathFor(options.config);
    const packageInfo = yield* optionalInfo(options.fs, packagePath);
    if (packageInfo === undefined || !packageInfo.isFile || packageInfo.isSymbolicLink)
      return false;
    return yield* safeRealPath(options.fs, canonicalRoot, packagePath);
  },
);
