import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { fileURLToPath } from "node:url";
import { effectYieldsPlugin } from "./effect-yields.ts";

const fixturePath = fileURLToPath(new URL("../tests/fixtures/compiled-assets.ts", import.meta.url));
const platformLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer);

const bundle = (entrypoint: string) =>
  Effect.tryPromise(() =>
    Bun.build({
      entrypoints: [entrypoint],
      target: "bun",
      packages: "external",
      plugins: [effectYieldsPlugin],
    }),
  );

describe("effect yields plugin", () => {
  it.live(
    "simplifies Effect yields and keeps ordinary generator delegation",
    () =>
      Effect.gen(function* () {
        const { outputs } = yield* bundle(fixturePath);
        const code = yield* Effect.promise(() => outputs[0]?.text() ?? Promise.resolve(""));

        // A service tag, a tagged error, an Effect.fn call and an Effect value.
        expect(code).toMatch(/yield\s+ProbeService\b/);
        expect(code).toMatch(/yield\s+new ProbeError\b/);
        expect(code).toMatch(/yield\s+readService\(\)/);
        expect(code).toMatch(/yield\s+failure\b/);
        expect(code.match(/yield\*\s*ordinaryGenerator\(\)/g)).toHaveLength(2);
        // Yields inside a plain generator stay delegated, since Effect does not run it directly.
        expect(code).toMatch(/yield\*\s*Effect\d*\.succeed\(20\)/);
      }),
    30_000,
  );

  it.live(
    "fails a build in which it rewrites nothing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-effect-yields-" });
        const entrypoint = path.join(directory, "plain.ts");
        yield* fs.writeFileString(entrypoint, "export const value: number = 1;\n");

        const error = yield* Effect.flip(bundle(entrypoint));

        expect(String(error.cause)).toContain("effect-yields rewrote no files");
      }).pipe(Effect.provide(platformLayer)),
    30_000,
  );
});
