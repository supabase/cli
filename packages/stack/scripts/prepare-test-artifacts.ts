import { NodeCrypto, NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Layer } from "effect";
import { catalogPins, prepareNativeArtifact } from "../src/Artifacts.ts";
import { testArtifactCacheRoot } from "../tests/artifact-cache.ts";
import { database15, orioledb } from "../tests/pins.ts";

/**
 * Downloads every default native artifact into the shared test cache, as CI fills its disk.
 * With `--images`, prints every catalog container image instead so CI can pull them.
 * With `--test-images`, prints only the images the engine integration suites run: every default
 * pin plus the PostgreSQL 15 and OrioleDB test pins.
 */
const prepareNative = Effect.forEach(
  catalogPins().filter(({ isDefault }) => isDefault),
  ({ service, pin }) =>
    prepareNativeArtifact({ service, pin }, testArtifactCacheRoot).pipe(
      Effect.tap((artifact) => Console.log(`${service} ${artifact.version}`)),
    ),
  { concurrency: "unbounded", discard: true },
).pipe(Effect.withSpan("Stack.prepareNativeArtifacts"));

const printImages = Effect.forEach(catalogPins(), ({ pin }) => Console.log(pin.image), {
  discard: true,
});

const printTestImages = Effect.forEach(
  [
    ...catalogPins()
      .filter(({ isDefault }) => isDefault)
      .map(({ pin }) => pin.image),
    database15.image,
    orioledb.image,
  ],
  (image) => Console.log(image),
  { discard: true },
);

(process.argv.includes("--test-images")
  ? printTestImages
  : process.argv.includes("--images")
    ? printImages
    : prepareNative
).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layerSecureRandom,
      NodeCrypto.layerDigest,
      NodeHttpClient.layerNodeHttp,
    ),
  ),
  NodeRuntime.runMain,
);
