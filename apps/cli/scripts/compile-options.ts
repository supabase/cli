import { BunCrypto, BunServices } from "@effect/platform-bun";
import { stackSourceDigest } from "@supabase/stack/internal/release";
import { Effect, Layer } from "effect";

/**
 * Shared compile options keep release, local, and E2E builds exercising the shipped binary
 * compilation behavior.
 */
export const compileOptions = {
  minify: true,
  bytecode: true,
  bytecodeDepth: 2,
  format: "esm",
  // Keeps the CLI command graph out of the startup of each native service supervisor and the stack
  // host, which the binary re-executes itself as.
  splitting: true,
  // `oxfmt` is an optional peer of `@supabase/postgrest-typegen`, loaded only by the default
  // TypeScript formatter; `gen types` supplies its own, so the binary ships without it.
  // `@react-email/render` is an optional peer of `posthog-node`, loaded only by its email
  // rendering API, which the CLI's telemetry client never calls.
  external: ["oxfmt", "@react-email/render"],
} as const satisfies Partial<Bun.BuildConfig>;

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
