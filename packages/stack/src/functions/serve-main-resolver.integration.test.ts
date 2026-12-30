// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem exposes stat but no no-follow lstat; the resolver fixture must verify symlink rejection.
import { lstat } from "node:fs/promises";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect, it } from "@effect/vitest";
import {
  createWorkerServicePathResolver,
  packageJsonContainedFor,
  resolveFunctionConfig,
  sourceTreeVersion,
  type FunctionFileSystem,
  FunctionFileSystemError,
} from "./serve-main-resolver.ts";
const makeNodeFileSystem = (fs: FileSystem.FileSystem): FunctionFileSystem => ({
  lstat: (path) =>
    Effect.tryPromise({
      try: () => lstat(path),
      catch: (cause) => new FunctionFileSystemError({ cause }),
    }).pipe(
      Effect.map((info) => ({
        isDirectory: info.isDirectory(),
        isFile: info.isFile(),
        isSymbolicLink: info.isSymbolicLink(),
        size: info.size,
        modifiedAtMs: info.mtimeMs,
      })),
    ),
  realPath: (path) =>
    fs.realPath(path).pipe(Effect.mapError((cause) => new FunctionFileSystemError({ cause }))),
  readDirectory: (path) =>
    fs.readDirectory(path).pipe(Effect.mapError((cause) => new FunctionFileSystemError({ cause }))),
  readTextFile: (path) =>
    fs
      .readFileString(path)
      .pipe(Effect.mapError((cause) => new FunctionFileSystemError({ cause }))),
});
describe("Edge Runtime worker service paths", () => {
  it("keeps stable identities for functions that share a source directory", () => {
    let nextWorker = 0;
    const resolveWorkerPath = createWorkerServicePathResolver(
      () => `/tmp/supabase-worker-${++nextWorker}`,
    );
    const alpha = {
      entrypointPath: "/functions/shared/alpha.ts",
      importMapPath: "",
      importMapDiscoveredByRuntime: false,
      staticFiles: [],
      verifyJWT: true,
    };
    const beta = { ...alpha, entrypointPath: "/functions/shared/beta.ts" };
    expect(resolveWorkerPath("alpha", alpha)).toBe("/functions/shared");
    expect(resolveWorkerPath("beta", beta)).toBe("/tmp/supabase-worker-1");
    expect(resolveWorkerPath("alpha", alpha)).toBe("/functions/shared");
    expect(
      resolveWorkerPath("isolated", { ...alpha, entrypointPath: "/functions/isolated/index.ts" }),
    ).toBe("/functions/isolated");
  });
});
describe("Edge Runtime functions source version", () => {
  it.live("changes with an edit anywhere a worker loads from, and with nothing else", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-" }),
      );
      const root = path.join(project, "supabase", "functions");
      const entrypoint = path.join(root, "hello", "index.ts");
      const importMap = path.join(project, "supabase", "import_map.json");
      const projectConfig = path.join(project, "deno.json");
      const linkedShared = path.join(project, "shared", "cors.ts");
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-outside-" });
      yield* fs.makeDirectory(path.dirname(entrypoint), { recursive: true });
      yield* fs.makeDirectory(path.dirname(linkedShared), { recursive: true });
      yield* fs.writeFileString(entrypoint, "export default 1");
      yield* fs.writeFileString(importMap, "{}");
      yield* fs.writeFileString(projectConfig, "{}");
      yield* fs.writeFileString(linkedShared, "export const cors = {}");
      yield* fs.writeFileString(path.join(outside, "big.ts"), "export {}");
      yield* fs.symlink(path.dirname(linkedShared), path.join(root, "_shared"));
      yield* fs.symlink(outside, path.join(root, "escaped"));
      const version = sourceTreeVersion({
        root,
        filesRoot: project,
        config: {
          entrypointPath: entrypoint,
          importMapPath: importMap,
          importMapDiscoveredByRuntime: false,
          staticFiles: [],
          verifyJWT: false,
        },
        fs: makeNodeFileSystem(fs),
      });
      let previous = yield* version;
      const changed = Effect.gen(function* () {
        const next = yield* version;
        const differs = next !== previous;
        previous = next;
        return differs;
      });
      expect(yield* changed).toBe(false);

      /* Not source: an installed dependency, or a file a symlink outside the project points at. */
      yield* fs.makeDirectory(path.join(root, "hello", "node_modules", "dep"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "hello", "node_modules", "dep", "index.js"), "1");
      yield* fs.writeFileString(path.join(outside, "big.ts"), "export const big = 1");
      expect(yield* changed).toBe(false);

      /* Same byte length, later modification time: the edit a size check alone would miss. */
      yield* fs.writeFileString(linkedShared, "export const cors = []");
      yield* fs.utimes(linkedShared, 1_893_456_000, 1_893_456_000);
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(importMap, '{"imports":{}}');
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(projectConfig, '{"imports":{}}');
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(path.join(root, "hello", "extra.ts"), "export {}");
      expect(yield* changed).toBe(true);

      /* A local import map target outside the functions root, as a monorepo shares code. */
      const library = path.join(project, "packages", "lib", "mod.ts");
      yield* fs.makeDirectory(path.dirname(library), { recursive: true });
      yield* fs.writeFileString(library, "export const lib = 1");
      yield* fs.writeFileString(importMap, '{"imports":{"@lib/":"../packages/lib/"}}');
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(library, "export const lib = 2");
      yield* fs.utimes(library, 1_893_456_100, 1_893_456_100);
      expect(yield* changed).toBe(true);

      /* Pointing `_shared` at another directory that is already hashed is an edit too. */
      yield* fs.remove(path.join(root, "_shared"));
      yield* fs.symlink(path.join(root, "hello"), path.join(root, "_shared"));
      expect(yield* changed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("checks eight files of a folder at a time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-many-" });
      for (let i = 0; i < 20; i++) yield* fs.writeFileString(path.join(root, `f${i}.ts`), "1");
      const files = makeNodeFileSystem(fs);
      let running = 0;
      let most = 0;
      yield* sourceTreeVersion({
        root,
        filesRoot: root,
        config: {
          entrypointPath: path.join(root, "f0.ts"),
          importMapPath: "",
          importMapDiscoveredByRuntime: false,
          staticFiles: [],
          verifyJWT: false,
        },
        fs: {
          ...files,
          lstat: (file) =>
            Effect.suspend(() => {
              most = Math.max(most, ++running);
              return files.lstat(file);
            }).pipe(Effect.ensuring(Effect.sync(() => running--))),
        },
      });
      expect(most).toBe(8);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
describe("Edge Runtime functions source version with static files", () => {
  it.live("changes when a static file outside the functions root is edited or added", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-static-" }),
      );
      const root = path.join(project, "supabase", "functions");
      const entrypoint = path.join(root, "hello", "index.ts");
      const page = path.join(project, "templates", "page.html");
      const logo = path.join(project, "assets", "logo.svg");
      for (const file of [entrypoint, page, logo]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "1");
      }
      const version = sourceTreeVersion({
        root,
        filesRoot: project,
        config: {
          entrypointPath: entrypoint,
          importMapPath: "",
          importMapDiscoveredByRuntime: false,
          staticFiles: [path.join(project, "templates", "*.html"), logo],
          verifyJWT: false,
        },
        fs: makeNodeFileSystem(fs),
      });
      let previous = yield* version;
      const changed = Effect.gen(function* () {
        const next = yield* version;
        const differs = next !== previous;
        previous = next;
        return differs;
      });
      yield* fs.writeFileString(page, "22");
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(path.join(project, "templates", "other.html"), "1");
      expect(yield* changed).toBe(true);
      yield* fs.writeFileString(logo, "22");
      expect(yield* changed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
describe("Edge Runtime functions source version outside the functions root", () => {
  it.live("tracks an entrypoint outside the root, and fails on a directory it cannot list", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-outside-" }),
      );
      const entrypoint = path.join(project, "src", "hello", "index.ts");
      yield* fs.makeDirectory(path.dirname(entrypoint), { recursive: true });
      yield* fs.writeFileString(entrypoint, "export default 1");
      const nodeFileSystem = makeNodeFileSystem(fs);
      const locked = path.join(project, "src", "hello", "locked");
      const versionWith = (fileSystem: FunctionFileSystem) =>
        sourceTreeVersion({
          root: path.join(project, "supabase", "functions"),
          filesRoot: project,
          config: {
            entrypointPath: entrypoint,
            importMapPath: "",
            importMapDiscoveredByRuntime: false,
            staticFiles: [],
            verifyJWT: false,
          },
          fs: fileSystem,
        });
      const initial = yield* versionWith(nodeFileSystem);
      yield* fs.writeFileString(entrypoint, "export default 2");
      yield* fs.utimes(entrypoint, 1_893_456_000, 1_893_456_000);
      expect(yield* versionWith(nodeFileSystem)).not.toBe(initial);

      yield* fs.makeDirectory(locked);
      const failure = yield* versionWith({
        ...nodeFileSystem,
        readDirectory: (directory) =>
          directory === locked
            ? Effect.fail(new FunctionFileSystemError({ cause: "EACCES" }))
            : nodeFileSystem.readDirectory(directory),
      }).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(FunctionFileSystemError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
describe("Edge Runtime functions source version from Deno configs", () => {
  it.live("follows only the maps Edge Runtime loads, including a referenced importMap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-config-" }),
      );
      const root = path.join(project, "supabase", "functions");
      const entrypoint = path.join(root, "hello", "index.ts");
      const library = path.join(project, "lib", "mod.ts");
      const build = path.join(project, "dist", "out.js");
      const dependency = path.join(project, "node_modules", "dep", "index.js");
      for (const file of [entrypoint, library, build, dependency]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "export {}");
      }
      /* The function's own deno.json is the nearest config; the project one is shadowed. */
      yield* fs.writeFileString(
        path.join(root, "hello", "deno.json"),
        `{"importMap":"file://localhost${path.join(project, "supabase", "import_map.json")}","imports":{"blocked":null}}`,
      );
      /* A plain import map cannot reference another one, so `other.json` is never read. */
      yield* fs.writeFileString(
        path.join(project, "supabase", "import_map.json"),
        '{"imports":{"@lib/":"../lib/"},"importMap":"../other.json"}',
      );
      yield* fs.writeFileString(
        path.join(project, "other.json"),
        '{"imports":{"@dist/":"./dist/"}}',
      );
      yield* fs.writeFileString(path.join(project, "deno.json"), '{"imports":{"@/":"./"}}');
      yield* fs.symlink(path.join(project, "node_modules", "dep"), path.join(root, "dep"));
      const version = sourceTreeVersion({
        root,
        filesRoot: project,
        config: {
          entrypointPath: entrypoint,
          importMapPath: "",
          importMapDiscoveredByRuntime: false,
          staticFiles: [],
          verifyJWT: false,
        },
        fs: makeNodeFileSystem(fs),
      });
      const initial = yield* version;

      /* Not loaded: a file only the shadowed project config maps, or one behind node_modules. */
      yield* fs.writeFileString(build, "export const out = 1");
      yield* fs.writeFileString(dependency, "export const dep = 1");
      expect(yield* version).toBe(initial);

      yield* fs.writeFileString(library, "export const lib = 1");
      const edited = yield* version;
      expect(edited).not.toBe(initial);

      /* A referenced map that is a symlink: its target is hashed, its entries resolve from the link. */
      const linkedMap = path.join(project, "maps", "deep", "real.json");
      yield* fs.makeDirectory(path.dirname(linkedMap), { recursive: true });
      yield* fs.writeFileString(linkedMap, '{"imports":{"@lib/":"../lib/"}}');
      yield* fs.remove(path.join(project, "supabase", "import_map.json"));
      yield* fs.symlink(linkedMap, path.join(project, "supabase", "import_map.json"));
      const linked = yield* version;
      yield* fs.writeFileString(linkedMap, '{"imports":{"@lib/":"../lib/","@x/":"../x/"}}');
      const remapped = yield* version;
      expect(remapped).not.toBe(linked);
      yield* fs.writeFileString(library, "export const lib = 22");
      expect(yield* version).not.toBe(remapped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("follows a commented Deno config with trailing commas, keeping `//` inside strings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-jsonc-" }),
      );
      const root = path.join(project, "supabase", "functions");
      const entrypoint = path.join(root, "hello", "index.ts");
      const library = path.join(project, "lib", "mod.ts");
      for (const file of [entrypoint, library]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "export {}");
      }
      yield* fs.writeFileString(
        path.join(root, "hello", "deno.jsonc"),
        '// shared code\n{"imports":{"@lib/":"../../../lib/","@x/":"https://x.test/",/* remote */\u00a0},\u0085}',
      );
      const version = sourceTreeVersion({
        root,
        filesRoot: project,
        config: {
          entrypointPath: entrypoint,
          importMapPath: "",
          importMapDiscoveredByRuntime: false,
          staticFiles: [],
          verifyJWT: false,
        },
        fs: makeNodeFileSystem(fs),
      });
      const initial = yield* version;
      yield* fs.writeFileString(library, "export const lib = 1");
      expect(yield* version).not.toBe(initial);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads a Deno config once when it is both the import map and the nearest config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-version-read-once-" }),
      );
      const entrypoint = path.join(root, "hello", "index.ts");
      const denoConfig = path.join(root, "hello", "deno.json");
      yield* fs.makeDirectory(path.dirname(entrypoint), { recursive: true });
      yield* fs.writeFileString(entrypoint, "export {}");
      yield* fs.writeFileString(denoConfig, '{"imports":{"@shared/":"../_shared/"}}');
      const reads: string[] = [];
      const nodeFileSystem = makeNodeFileSystem(fs);
      yield* sourceTreeVersion({
        root,
        filesRoot: root,
        config: {
          entrypointPath: entrypoint,
          importMapPath: denoConfig,
          importMapDiscoveredByRuntime: true,
          staticFiles: [],
          verifyJWT: false,
        },
        fs: {
          ...nodeFileSystem,
          readTextFile: (file) =>
            Effect.sync(() => reads.push(file)).pipe(
              Effect.andThen(nodeFileSystem.readTextFile(file)),
            ),
        },
      });
      expect(reads).toEqual([denoConfig]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
describe("Edge Runtime request-time function resolver", () => {
  it.live("resolves current filesystem paths for create/delete", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-resolver-" });
      const hello = path.join(root, "hello");
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(hello, "deno.json"), "{}");
      const canonicalRoot = yield* fs.realPath(root);
      const defaults = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {},
        fs: nodeFileSystem,
      });
      expect(defaults).toMatchObject({
        entrypointPath: path.join(canonicalRoot, "hello", "index.ts"),
        importMapPath: path.join(canonicalRoot, "hello", "deno.json"),
        verifyJWT: true,
      });
      const created = path.join(root, "new-function");
      yield* fs.makeDirectory(created);
      yield* fs.writeFileString(path.join(created, "index.ts"), "export default 3");
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "new-function",
          overrides: {},
          fs: nodeFileSystem,
        }),
      ).toMatchObject({
        verifyJWT: true,
        entrypointPath: path.join(canonicalRoot, "new-function", "index.ts"),
      });
      yield* fs.remove(path.join(hello, "index.ts"));
      expect(
        yield* resolveFunctionConfig({ root, slug: "hello", overrides: {}, fs: nodeFileSystem }),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("discovers a contained package.json for a function without an import map", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-package-discovery-",
      });
      const hello = path.join(root, "hello");
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(hello, "package.json"), "{}");
      const config = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {},
        fs: nodeFileSystem,
      });
      expect(config).toBeDefined();
      if (config === undefined) return yield* Effect.die("function config was not resolved");
      expect(
        yield* packageJsonContainedFor({
          root,
          config: { ...config, importMapPath: "" },
          fs: nodeFileSystem,
        }),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("normalizes persisted empty entrypoint settings to index.ts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-empty-entrypoint-",
      });
      const functionRoot = path.join(root, "hello");
      yield* fs.makeDirectory(functionRoot, { recursive: true });
      yield* fs.writeFileString(path.join(functionRoot, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(functionRoot, "deno.json"), "{}");
      const canonicalRoot = yield* fs.realPath(root);
      const config = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {
          hello: {
            enabled: true,
            verify_jwt: false,
            import_map: "",
            entrypoint: "",
            static_files: [],
            env: {},
          },
        },
        fs: nodeFileSystem,
      });
      expect(config).toMatchObject({
        entrypointPath: path.join(canonicalRoot, "hello", "index.ts"),
        importMapPath: path.join(canonicalRoot, "hello", "deno.json"),
        verifyJWT: false,
      });
      yield* fs.writeFileString(path.join(functionRoot, "custom.ts"), "export default 2");
      const explicit = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {
          hello: {
            enabled: true,
            verify_jwt: false,
            import_map: "",
            entrypointPath: "custom.ts",
            entrypoint: "index.ts",
            static_files: [],
            env: {},
          },
        },
        fs: nodeFileSystem,
      });
      expect(explicit?.entrypointPath).toBe(path.join(canonicalRoot, "hello", "custom.ts"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("merges the global default env beneath each function's own env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-resolver-env-" });
      for (const slug of ["hello", "plain"]) {
        yield* fs.makeDirectory(path.join(root, slug), { recursive: true });
        yield* fs.writeFileString(path.join(root, slug, "index.ts"), "export default 1");
      }
      const overrides = {
        $default: { env: { SHARED: "first\nsecond", LOCAL: "global" } },
        hello: { env: { LOCAL: "function" } },
      };
      const env = (slug: string) =>
        resolveFunctionConfig({ root, slug, overrides, fs: nodeFileSystem }).pipe(
          Effect.map((config) => config?.env),
        );
      expect(yield* env("hello")).toEqual({ SHARED: "first\nsecond", LOCAL: "function" });
      expect(yield* env("plain")).toEqual({ SHARED: "first\nsecond", LOCAL: "global" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("accepts an absolute entrypoint inside the functions root without a slug directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-absolute-entrypoint-",
      });
      const entrypoint = path.join(root, "legacy", "index.ts");
      yield* fs.makeDirectory(path.join(root, "legacy"), { recursive: true });
      yield* fs.writeFileString(entrypoint, "export default 1");
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "hello",
          overrides: { hello: { entrypointPath: entrypoint } },
          fs: nodeFileSystem,
        }),
      ).toMatchObject({
        entrypointPath: entrypoint,
        importMapPath: "",
        verifyJWT: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("applies global defaults to newly discovered functions while preserving overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-defaults-",
      });
      const hello = path.join(root, "hello");
      const created = path.join(root, "created");
      const canonicalRoot = yield* fs.realPath(root);
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.makeDirectory(created, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(created, "index.ts"), "export default 2");
      yield* fs.writeFileString(path.join(root, "shared-deno.json"), "{}");
      const defaults = {
        verify_jwt: false,
        import_map_root: "shared-deno.json",
      };
      const overrides = {
        $default: defaults,
        hello: { verify_jwt: true },
      };
      expect(
        yield* resolveFunctionConfig({ root, slug: "created", overrides, fs: nodeFileSystem }),
      ).toMatchObject({
        verifyJWT: false,
        importMapPath: path.join(canonicalRoot, "shared-deno.json"),
      });
      expect(
        yield* resolveFunctionConfig({ root, slug: "hello", overrides, fs: nodeFileSystem }),
      ).toMatchObject({
        verifyJWT: true,
        importMapPath: path.join(canonicalRoot, "shared-deno.json"),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("keeps a closed per-function import map relative to that function", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-import-map-",
      });
      const hello = path.join(root, "hello");
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(root, "shared-deno.json"), "{}");
      yield* fs.writeFileString(path.join(hello, "custom-deno.json"), "{}");
      const canonicalRoot = yield* fs.realPath(root);
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "hello",
          overrides: {
            $default: { import_map_root: "shared-deno.json" },
            hello: { import_map: "custom-deno.json" },
          },
          fs: nodeFileSystem,
        }),
      ).toMatchObject({
        importMapPath: path.join(canonicalRoot, "hello", "custom-deno.json"),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("marks the Deno config Edge Runtime discovers from the entrypoint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-deno-config-",
      });
      const hello = path.join(root, "hello");
      const shared = path.join(root, "shared");
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.makeDirectory(shared, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(hello, "deno.json"), "{}");
      yield* fs.writeFileString(path.join(shared, "index.ts"), "export default 2");
      yield* fs.writeFileString(path.join(root, "deno.json"), "{}");
      const canonicalRoot = yield* fs.realPath(root);

      const template = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: { hello: { import_map: path.join(canonicalRoot, "hello", "deno.json") } },
        fs: nodeFileSystem,
      });
      const discovered = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {},
        fs: nodeFileSystem,
      });
      const ancestor = yield* resolveFunctionConfig({
        root,
        slug: "shared",
        overrides: { $default: { import_map_root: "deno.json" } },
        fs: nodeFileSystem,
      });

      expect(template).toMatchObject({
        importMapPath: path.join(canonicalRoot, "hello", "deno.json"),
        importMapDiscoveredByRuntime: true,
      });
      expect(discovered).toMatchObject({
        importMapPath: path.join(canonicalRoot, "hello", "deno.json"),
        importMapDiscoveredByRuntime: true,
      });
      expect(ancestor).toMatchObject({
        importMapPath: path.join(canonicalRoot, "deno.json"),
        importMapDiscoveredByRuntime: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("walks from the normalized entrypoint when it contains parent segments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-parent-segments-",
      });
      const canonicalRoot = yield* fs.realPath(root);
      const hello = path.join(canonicalRoot, "hello");
      yield* fs.makeDirectory(path.join(hello, "nested"), { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(hello, "nested", "deno.json"), "{}");
      yield* fs.writeFileString(path.join(canonicalRoot, "deno.json"), "{}");

      const config = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: {
          $default: { import_map_root: "deno.json" },
          hello: { entrypointPath: `${hello}/nested/../index.ts` },
        },
        fs: nodeFileSystem,
      });

      expect(config).toMatchObject({
        importMapPath: path.join(canonicalRoot, "deno.json"),
        importMapDiscoveredByRuntime: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("keeps import maps Edge Runtime would not discover as explicit import maps", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-plain-import-map-",
      });
      const hello = path.join(root, "hello");
      yield* fs.makeDirectory(hello, { recursive: true });
      yield* fs.writeFileString(path.join(hello, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(hello, "deno.json"), "{}");
      yield* fs.writeFileString(path.join(hello, "import_map.json"), "{}");
      yield* fs.writeFileString(path.join(root, "deno.json"), "{}");

      const plain = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: { hello: { import_map: "import_map.json" } },
        fs: nodeFileSystem,
      });
      const shadowed = yield* resolveFunctionConfig({
        root,
        slug: "hello",
        overrides: { $default: { import_map_root: "deno.json" } },
        fs: nodeFileSystem,
      });

      expect(plain?.importMapDiscoveredByRuntime).toBe(false);
      expect(shadowed?.importMapDiscoveredByRuntime).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("accepts a symlinked functions root while enforcing canonical descendants", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-root-link-",
      });
      const canonical = path.join(root, "canonical");
      const configured = path.join(root, "configured");
      yield* fs.makeDirectory(path.join(canonical, "hello"), { recursive: true });
      yield* fs.writeFileString(path.join(canonical, "hello", "index.ts"), "export default 1");
      yield* fs.symlink(canonical, configured);
      const found = yield* resolveFunctionConfig({
        root: configured,
        slug: "hello",
        overrides: {},
        fs: nodeFileSystem,
      });
      expect(found?.entrypointPath).toBe(
        path.join(yield* fs.realPath(canonical), "hello", "index.ts"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("allows package.json discovery under a symlinked functions root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-package-root-link-",
      });
      const canonical = path.join(root, "canonical");
      const configured = path.join(root, "configured");
      const functionRoot = path.join(canonical, "hello");
      yield* fs.makeDirectory(functionRoot, { recursive: true });
      yield* fs.writeFileString(path.join(functionRoot, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(functionRoot, "package.json"), "{}");
      yield* fs.symlink(canonical, configured);
      const config = yield* resolveFunctionConfig({
        root: configured,
        slug: "hello",
        overrides: {},
        fs: nodeFileSystem,
      });
      expect(config).toBeDefined();
      if (config === undefined) return yield* Effect.die("function config was not resolved");
      expect(
        yield* packageJsonContainedFor({
          root: configured,
          config: { ...config, importMapPath: "" },
          fs: nodeFileSystem,
        }),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("requires an absolute root and rejects traversal and symlink escapes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-functions-resolver-paths-" });
      const outside = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-outside-",
      });
      yield* fs.makeDirectory(path.join(root, "safe"));
      yield* fs.writeFileString(path.join(root, "safe", "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(outside, "index.ts"), "export default 2");
      expect(
        yield* resolveFunctionConfig({ root: "", slug: "safe", overrides: {}, fs: nodeFileSystem }),
      ).toBeUndefined();
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "safe",
          overrides: { safe: { entrypoint: "../outside.ts" } },
          fs: nodeFileSystem,
        }),
      ).toBeUndefined();
      yield* fs.symlink(outside, path.join(root, "escaped"));
      expect(
        yield* resolveFunctionConfig({ root, slug: "escaped", overrides: {}, fs: nodeFileSystem }),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("fails closed when a static wildcard tree contains a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFileSystem = makeNodeFileSystem(fs);
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-static-",
      });
      const outside = yield* fs.makeTempDirectoryScoped({
        prefix: "stack-functions-resolver-static-outside-",
      });
      const canonicalRoot = yield* fs.realPath(root);
      const functionRoot = path.join(root, "hello");
      const publicRoot = path.join(functionRoot, "public");
      yield* fs.makeDirectory(publicRoot, { recursive: true });
      yield* fs.writeFileString(path.join(functionRoot, "index.ts"), "export default 1");
      yield* fs.writeFileString(path.join(outside, "package.json"), "{}");
      yield* fs.symlink(
        path.join(outside, "package.json"),
        path.join(functionRoot, "package.json"),
      );
      const config = {
        entrypointPath: path.join(functionRoot, "index.ts"),
        importMapPath: "",
        importMapDiscoveredByRuntime: false,
        staticFiles: [],
        verifyJWT: true,
      };
      expect(yield* packageJsonContainedFor({ root, config, fs: nodeFileSystem })).toBe(false);
      yield* fs.remove(path.join(functionRoot, "package.json"));
      yield* fs.writeFileString(path.join(publicRoot, "ok.txt"), "ok");
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "hello",
          overrides: { hello: { static_files: ["public/*.txt"] } },
          fs: nodeFileSystem,
        }),
      ).toMatchObject({ staticFiles: [path.join(canonicalRoot, "hello", "public", "*.txt")] });
      yield* fs.writeFileString(path.join(outside, "secret.txt"), "secret");
      yield* fs.symlink(path.join(outside, "secret.txt"), path.join(publicRoot, "link.txt"));
      expect(
        yield* resolveFunctionConfig({
          root,
          slug: "hello",
          overrides: { hello: { static_files: ["public/*.txt"] } },
          fs: nodeFileSystem,
        }),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
