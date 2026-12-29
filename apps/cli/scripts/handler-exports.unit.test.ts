import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { fileURLToPath } from "node:url";
import * as Platform from "../src/shared/runtime/platform.ts";

const srcDir = fileURLToPath(new URL("../src", import.meta.url));

describe("handler modules", () => {
  // Compiled binaries replace every handler export with a forwarding function.
  it.live(
    "export only functions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const files = (yield* fs.readDirectory(srcDir, { recursive: true })).filter((file) =>
          file.endsWith(".handler.ts"),
        );
        const offenders = yield* Effect.forEach(files, (file) =>
          Effect.promise(
            (): Promise<Record<string, unknown>> => import(path.join(srcDir, file)),
          ).pipe(
            Effect.map((exports) =>
              Object.entries(exports)
                .filter(
                  ([, value]) => typeof value !== "function" || String(value).startsWith("class"),
                )
                .map(([name]) => `${file}: move ${name} out of the handler module`),
            ),
          ),
        );
        expect(files).not.toEqual([]);
        expect(offenders.flat()).toEqual([]);
      }).pipe(Effect.provide(Platform.layer)),
    60_000,
  );
});
