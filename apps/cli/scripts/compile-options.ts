import { BunCrypto, BunServices } from "@effect/platform-bun";
import { stackSourceDigest } from "@supabase/stack/internal/release";
import { Effect, Layer } from "effect";
import process from "node:process";
import { effectYieldsPlugin } from "./effect-yields.ts";

const sharedOptions = {
  minify: true,
  // Keeps the CLI command graph out of the startup of each native service supervisor and the stack
  // host, which the binary re-executes itself as.
  splitting: true,
  external: ["oxfmt", "@react-email/render"],
} as const satisfies Partial<Bun.BuildConfig>;

/** Returns shared settings for native AOT and cross-target bytecode builds. */
export const compileOptions = (outfile: string, target?: Bun.Build.CompileTarget) => {
  const nativeTarget = target === undefined || isNativeTarget(target);
  const nativeCompileOptions = {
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
  } satisfies Bun.CompileBuildOptions;
  return {
    ...sharedOptions,
    compile: {
      outfile,
      ...(target === undefined ? {} : { target }),
      ...(nativeTarget ? nativeCompileOptions : { trim: true }),
      autoloadDotenv: true,
      autoloadBunfig: true,
    },
    ...(nativeTarget
      ? { plugins: [effectYieldsPlugin] }
      : {
          bytecode: true,
          bytecodeDepth: 2 as const,
          format: "esm" as const,
        }),
  } satisfies Partial<Bun.BuildConfig>;
};

const isNativeTarget = (target: Bun.Build.CompileTarget) => {
  const normalized = target
    .replace(/^bun-/, "")
    .replace(/-baseline(?=-|$)/, "")
    .replace(/-musl$/, "");
  const platform = process.platform === "win32" ? "windows" : process.platform;
  if (normalized !== `${platform}-${process.arch}`) return false;
  if (platform !== "linux") return true;
  const report = process.report.getReport();
  const header = "header" in report ? report.header : undefined;
  const isMusl =
    typeof header !== "object" || header === null || !("glibcVersionRuntime" in header);
  return target.endsWith("-musl") === isMusl;
};

/**
 * Embeds the stack release of the sources being compiled, so the binary drives exactly the owners
 * started from the same stack sources, whether compiled or run from source.
 */
export const stackReleaseDefine = () =>
  Effect.runPromise(
    stackSourceDigest.pipe(Effect.provide(Layer.merge(BunServices.layer, BunCrypto.layerDigest))),
  ).then((digest) => ({
    SUPABASE_STACK_BUILD_ID: JSON.stringify(digest),
  }));
