import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { fileURLToPath } from "node:url";
import { bytecodeOptions, cliBuildDefines, compileOptions } from "./compile-options.ts";

const fixturePath = fileURLToPath(new URL("../tests/fixtures/compiled-assets.ts", import.meta.url));
const platformLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer);

describe("compiled binary assets", () => {
  for (const [mode, options] of [
    ["AOT", compileOptions],
    ["bytecode", bytecodeOptions],
  ] as const) {
    it.live(
      `runs in a project with a bunfig preload, loading the parser, delegating Effects and evaluating only the selected handler in ${mode}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({
            prefix: "supabase-compiled-assets-",
          });
          const executable = path.join(directory, "assets-probe");
          const defines = yield* cliBuildDefines();
          const build = yield* Effect.promise(() =>
            Bun.build({
              entrypoints: [fixturePath],
              ...options(executable),
              define: { ...defines, SUPABASE_CLI_VERSION: JSON.stringify("7.8.9-beta.1") },
            }),
          );
          expect(build.success, build.logs.map((log) => log.message).join("\n")).toBe(true);

          yield* fs.writeFileString(
            path.join(directory, "bunfig.toml"),
            'preload = ["./setup.ts"]\n',
          );
          yield* fs.writeFileString(
            path.join(directory, "setup.ts"),
            'throw new Error("the project preload ran");\n',
          );

          const probe = Bun.spawn([executable], {
            cwd: directory,
            env: { SUPABASE_CLI_VERSION: "9.9.9" },
            stdout: "pipe",
            stderr: "pipe",
          });
          const [exitCode, stdout, stderr] = yield* Effect.all(
            [
              Effect.promise(() => probe.exited),
              Effect.promise(() => new Response(probe.stdout).text()),
              Effect.promise(() => new Response(probe.stderr).text()),
            ],
            { concurrency: "unbounded" },
          );
          expect(exitCode, stderr).toBe(0);

          const output: unknown = JSON.parse(stdout);
          expect(output).toMatchObject({
            version: "7.8.9-beta.1",
            helpCommands: expect.arrayContaining(["projects"]),
            parserFiles: 1,
            syncValue: "service:22:2",
            asyncValue: "async",
            failureValue: "expected",
            directFailure: "service",
            evaluatedBefore: [],
            evaluatedAfter: ["selected"],
            selectedValue: "selected result",
          });
          if (mode === "bytecode") return;
          if (typeof output !== "object" || output === null || !("diagnosticStack" in output))
            throw new Error("Compiled fixture did not report its diagnostic stack");
          const fixture = yield* fs.readFileString(fixturePath);
          const frame = /(?:^|[/\\])compiled-assets\.ts:(\d+):(\d+)/m.exec(
            String(output.diagnosticStack),
          );
          expect(frame).not.toBeNull();
          const line = Number(frame?.[1]);
          const column = Number(frame?.[2]);
          expect(
            fixture
              .split("\n")
              [line - 1]?.slice(column - 1)
              .startsWith('Error("compiled diagnostic position")'),
          ).toBe(true);
        }).pipe(Effect.provide(platformLayer)),
      60_000,
    );
  }
});
