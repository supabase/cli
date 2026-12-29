import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { expect, test } from "vitest";

const fixture = fileURLToPath(new URL("./operation-schema-fixture.ts", import.meta.url));
const tracker = fileURLToPath(new URL("./operation-schema-tracker.ts", import.meta.url));

test("a Bun bundle reads operation metadata without constructing its input schema and caches the first read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const build = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [fixture],
          target: "bun",
          minify: true,
          plugins: [
            {
              name: "observe-schema-construction",
              setup(builder) {
                builder.onResolve({ filter: /^effect\/Schema$/ }, ({ importer }) =>
                  importer.endsWith("contracts.ts") ? { path: tracker } : undefined,
                );
              },
            },
          ],
        }),
      );
      expect(build.success, build.logs.map((log) => log.message).join("\n")).toBe(true);
      const probe = Bun.spawnSync([process.execPath, "-"], { stdin: build.outputs[0]! });
      expect(probe.exitCode, probe.stderr.toString()).toBe(0);
      expect(JSON.parse(probe.stdout.toString())).toEqual({
        method: "POST",
        createdOnFirstRead: true,
        cached: true,
      });
    }),
  ));
