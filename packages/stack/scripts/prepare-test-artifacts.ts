import { NodeCrypto, NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Layer } from "effect";
import { catalogPins, prepareNativeArtifact } from "../src/Artifacts.ts";
import { testArtifactCacheRoot } from "../tests/artifact-cache.ts";
import { bunSlimImage, busyboxImage, debianHelperImage } from "../tests/helper-images.ts";
import { database15, orioledb } from "../tests/pins.ts";

/**
 * Downloads every default native artifact into the shared test cache, as CI fills its disk.
 * With `--images`, prints every catalog container image instead so CI can pull them.
 * With `--test-images`, prints only the images the engine integration suites run: every default
 * pin, the PostgreSQL 15 and OrioleDB test pins, and the suites' helper images.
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

const printTestImages = Effect.gen(function* () {
  const images = [
    ...catalogPins()
      .filter(({ isDefault }) => isDefault)
      .map(({ pin }) => pin.image),
    database15.image,
    orioledb.image,
    busyboxImage,
    debianHelperImage,
    yield* bunSlimImage,
  ];
  yield* Effect.forEach(images, (image) => Console.log(image), { discard: true });
});

Effect.gen(function* () {
  if (process.argv.includes("--test-images")) return yield* printTestImages;
  if (process.argv.includes("--images")) return yield* printImages;
  return yield* prepareNative;
}).pipe(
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
