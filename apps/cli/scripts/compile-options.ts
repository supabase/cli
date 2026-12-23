import { BunCrypto, BunServices } from "@effect/platform-bun";
import { stackSourceDigest } from "@supabase/stack/internal/release";
import { Effect, FileSystem, Layer, Path } from "effect";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { effectYieldsPlugin } from "./effect-yields.ts";
import { commandManifestPlugin } from "./command-manifest.ts";

const sharedOptions = {
  minify: true,
  // Keeps the CLI command graph out of the startup of each native service supervisor and the stack
  // host, which the binary re-executes itself as.
  splitting: true,
  // The CLI supplies its own gen types formatter and never calls the telemetry client's email renderer.
  external: ["oxfmt", "@react-email/render"],
} as const satisfies Partial<Bun.BuildConfig>;

const binaryOptions = (outfile: string, target?: Bun.Build.CompileTarget) => ({
  outfile,
  ...(target === undefined ? {} : { target }),
  // Projects can configure the CLI through a local .env file.
  autoloadDotenv: true,
  // A project's bunfig preload stops an AOT binary built without function source from starting.
  autoloadBunfig: false,
});

/** Compiles cross-target binaries with trimmed ESM bytecode. */
export const bytecodeOptions = (outfile: string, target?: Bun.Build.CompileTarget) =>
  ({
    ...sharedOptions,
    plugins: [commandManifestPlugin],
    bytecode: true,
    bytecodeDepth: 2,
    format: "esm",
    compile: { ...binaryOptions(outfile, target), trim: true },
  }) as const satisfies Partial<Bun.BuildConfig>;

/** Uses AOT only for a matching host runtime. */
export const compileOptions = (outfile: string, target?: Bun.Build.CompileTarget) => {
  if (target !== undefined && !isNativeTarget(target)) return bytecodeOptions(outfile, target);
  return aotOptions(outfile, target);
};

const aotOptions = (outfile: string, target?: Bun.Build.CompileTarget) => {
  return {
    ...sharedOptions,
    plugins: [commandManifestPlugin, effectYieldsPlugin],
    compile: {
      ...binaryOptions(outfile, target),
      aot: true,
      functionSource: false,
      trim: {
        // Dynamic imports keep unused Bun APIs reachable unless they are listed explicitly.
        remove: [
          "bundler",
          "test",
          "webview",
          "image",
          "s3",
          "redis",
          "sql",
          "html-rewriter",
          "ffi",
          "inspector",
          "shell",
          "profiler",
          "password",
          "interpreter",
        ],
      },
    },
  } satisfies Partial<Bun.BuildConfig>;
};

/** Compiles with AOT and fails when the requested target is not the build host. */
export const nativeCompileOptions = (outfile: string, target: Bun.Build.CompileTarget) => {
  if (!isNativeTarget(target))
    throw new Error(`Native AOT target ${target} does not match this build host`);
  return aotOptions(outfile, target);
};

const isNativeTarget = (target: Bun.Build.CompileTarget) => {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const normalized = target.replace(/^bun-/, "").replace(/-baseline(?=-|$)/, "");
  const host = `${platform}-${process.arch}`;
  if (platform !== "linux") return normalized === host;
  if (normalized !== host && normalized !== `${host}-musl`) return false;
  const report = process.report.getReport();
  const header = "header" in report ? report.header : undefined;
  if (typeof header !== "object" || header === null) return false;
  if (
    "glibcVersionRuntime" in header &&
    typeof header.glibcVersionRuntime === "string" &&
    header.glibcVersionRuntime.length > 0
  )
    return normalized === host;
  return normalized === `${host}-musl` && readMuslLoaderMap();
};

const readMuslLoaderMap = () => {
  try {
    return /\/ld-musl-[^/]+\.so\.1(?:\s|$)/m.test(readFileSync("/proc/self/maps", "utf8"));
  } catch {
    return false;
  }
};

// Importing the source root here would evaluate every handler before the manifest plugin runs.
const loadHelpRoot = Effect.fn("Build.loadHelpRoot")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "supabase-cli-help-" });
  const bundle = yield* Effect.promise(() =>
    Bun.build({
      entrypoints: [fileURLToPath(new URL("../src/cli/root.ts", import.meta.url))],
      target: "bun",
      external: sharedOptions.external,
      plugins: [commandManifestPlugin],
    }),
  );
  const entry = bundle.outputs.find((output) => output.kind === "entry-point");
  if (!entry) throw new Error("Missing CLI root bundle");
  const file = path.join(directory, "root.mjs");
  const bytes = yield* Effect.promise(() => entry.arrayBuffer());
  yield* fileSystem.writeFile(file, new Uint8Array(bytes));
  // Windows needs a drive letter when dependencies resolve paths relative to import.meta.url.
  const root: typeof import("../src/cli/root.ts") = require(file);
  return root;
});

/** Embeds root help and the stack digest that identifies owners started from the same sources. */
export const cliBuildDefines = Effect.fn("Build.cliDefines")(function* () {
  const digest = yield* stackSourceDigest.pipe(
    Effect.provide(Layer.merge(BunServices.layer, BunCrypto.layerDigest)),
  );
  const { rootCommand } = yield* loadHelpRoot().pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
  );
  const { rootHelpEntries } = yield* Effect.promise(() => import("../src/cli/root-help.ts"));
  return {
    SUPABASE_STACK_BUILD_ID: JSON.stringify(digest),
    SUPABASE_CLI_ROOT_HELP: JSON.stringify(rootHelpEntries(rootCommand)),
  };
});
