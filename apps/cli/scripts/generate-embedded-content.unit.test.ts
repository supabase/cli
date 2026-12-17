import * as Platform from "../src/shared/runtime/platform.ts";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { embeddedModulePath, renderEmbeddedModules } from "./generate-embedded-content.ts";

it.effect("committed embedded-content modules match a fresh render of their sources", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const module of yield* renderEmbeddedModules()) {
      const committed = yield* fs.readFileString(yield* embeddedModulePath(module));
      expect(
        committed === module.source,
        `${module.path} is stale; run \`pnpm run generate\``,
      ).toBe(true);
    }
  }).pipe(Effect.provide(Platform.layer)),
);
