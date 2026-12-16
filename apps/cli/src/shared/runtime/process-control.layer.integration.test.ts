import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { withoutBunNodeShim } from "../../../tests/helpers/node-path.ts";

const layerPath = JSON.stringify(
  fileURLToPath(new URL("./process-control.layer.ts", import.meta.url)),
);
const servicePath = JSON.stringify(
  fileURLToPath(new URL("./process-control.service.ts", import.meta.url)),
);
const outputLayerPath = JSON.stringify(
  fileURLToPath(new URL("../output/output.layer.ts", import.meta.url)),
);

// The CLI writes output through Effect's stdio sink. Two writes that each fit under Node's
// writable high-water mark but together overflow the pipe buffer leave bytes queued when `exit`
// runs, because the sink only waits for `drain` when a write returns `false`.
const writer = `import { NodeServices } from "@effect/platform-node";
import { Effect, Stdio, Stream } from "effect";
import { ProcessControl } from ${servicePath};
import { processControlLayer } from ${layerPath};
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  yield* Stream.make("a".repeat(40000), "b".repeat(40000)).pipe(Stream.run(stdio.stdout()));
  yield* (yield* ProcessControl).exit(0);
});
Effect.runPromise(program.pipe(Effect.provide([processControlLayer, NodeServices.layer])));`;

// Writes until a chunk is still queued for the stalled reader, whatever the pipe's capacity.
const fill = `const fill = (stdio, stream) =>
  Effect.gen(function* () {
    while (process[stream].writableLength === 0) yield* writeStdio(stdio, stream, "x".repeat(4096));
  });`;

// Like `runCli`, the writer holds SIGINT and SIGTERM until it exits, so only the flush can give up.
// MODE "before" takes the signal before exiting, as `runCli` does when it interrupts a command;
// "both" leaves stderr queued too.
const stalledWriter = `import { NodeServices } from "@effect/platform-node";
import { writeSync } from "node:fs";
import { Effect, Stdio } from "effect";
import { writeStdio } from ${outputLayerPath};
import { ProcessControl } from ${servicePath};
import { processControlLayer } from ${layerPath};
${fill}
const mode = process.env.MODE;
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const control = yield* ProcessControl;
  yield* control.holdSignals(["SIGINT", "SIGTERM"]);
  yield* fill(stdio, "stdout");
  if (mode === "both") yield* fill(stdio, "stderr");
  writeSync(3, "ready " + process.pid + "\\n");
  if (mode === "before") yield* control.awaitSignal();
  yield* control.exit(mode === "before" ? 130 : 0);
}).pipe(Effect.scoped);
Effect.runPromise(program.pipe(Effect.provide([processControlLayer, NodeServices.layer])));`;

const nodeExecutable = Effect.sync(() =>
  Bun.which("node", { PATH: withoutBunNodeShim(process.env["PATH"] ?? "") }),
).pipe(
  Effect.filterOrElse(
    (node) => node !== null,
    () => Effect.die(new Error("node not found")),
  ),
);

// The reader closes while a returned write is still queued, so EPIPE arrives after the sink stopped
// listening; the next write must see it rather than the process dying on it.
const lateClosedWriter = `import { NodeServices } from "@effect/platform-node";
import { writeFileSync } from "node:fs";
import { Effect, Stdio } from "effect";
import { writeStdio } from ${outputLayerPath};
import { keepClosedPipesNonFatal } from ${layerPath};
${fill}
keepClosedPipesNonFatal();
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  yield* fill(stdio, "stdout");
  writeFileSync(process.env.MARKER, "");
  yield* Effect.sleep("500 millis");
  const failure = yield* writeStdio(stdio, "stdout", "c").pipe(Effect.flip);
  process.stderr.write("next write: " + failure.reason.cause.code + "\\n");
});
Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)));`;

describe("processControlLayer exit", () => {
  it.live.each(["bun", "node"] as const)(
    "delivers output queued for a slow pipe reader before exiting (%s)",
    (runtime) =>
      Effect.gen(function* () {
        const executable =
          runtime === "bun"
            ? Bun.which("bun")
            : Bun.which("node", { PATH: withoutBunNodeShim(process.env["PATH"] ?? "") });
        if (!executable) {
          return yield* Effect.die(new Error(`${runtime} executable not found`));
        }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const runtimeArgs =
          runtime === "node" ? ["--conditions=@supabase/source", "--input-type=module"] : [];
        // The reader sleeps before draining, so the writer's second chunk is still queued.
        const count = yield* spawner.string(
          ChildProcess.make(
            "sh",
            ["-c", '"$0" "$@" | { sleep 1; wc -c; }', executable, ...runtimeArgs, "-e", writer],
            { cwd: import.meta.dirname },
          ),
        );
        expect(Number(count.trim())).toBe(80000);
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.live(
    "fails the next write once a pipe reader closed with output queued (node)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const marker = path.join(yield* fs.makeTempDirectoryScoped(), "written");
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // The reader never reads; it exits once the writer's marker appears.
          const output = yield* spawner.string(
            ChildProcess.make(
              "sh",
              [
                "-c",
                'exec 3>&1; { "$0" "$@" 2>&3; echo "exit $?" >&3; : > "$MARKER"; } | { while [ ! -e "$MARKER" ]; do sleep 0.05; done; }',
                yield* nodeExecutable,
                "--conditions=@supabase/source",
                "--input-type=module",
                "-e",
                lateClosedWriter,
              ],
              { cwd: import.meta.dirname, env: { MARKER: marker }, extendEnv: true },
            ),
          );
          expect(output.trim().split("\n")).toStrictEqual(["next write: EPIPE", "exit 0"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  // Bun's sink already waits for `drain` inside the command, where a signal interrupts it.
  it.live.each([
    { mode: "after", when: "during the exit flush", code: 0 },
    { mode: "before", when: "before exit", code: 130 },
    { mode: "both", when: "while stdout and stderr both wait", code: 0 },
  ])(
    "exits on one signal $when, past a reader that never drains (node)",
    ({ mode, code }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // `sleep` holds the pipe open without reading it, so the flush cannot finish on its own;
          // fd 3 carries the writer's pid and exit status past it. `detached` puts `sleep` in the
          // child's group, which closing the scope kills.
          const child = yield* spawner.spawn(
            ChildProcess.make(
              "sh",
              [
                "-c",
                'exec 3>&1; { if [ "$MODE" = both ]; then "$0" "$@" 2>&1; else "$0" "$@" 2>&3; fi; echo "exit $?" >&3; } | sleep 60 >/dev/null',
                yield* nodeExecutable,
                "--conditions=@supabase/source",
                "--input-type=module",
                "-e",
                stalledWriter,
              ],
              {
                cwd: import.meta.dirname,
                detached: true,
                env: { MODE: mode },
                extendEnv: true,
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
              },
            ),
          );
          const lines = yield* child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.tap((line) =>
              line.startsWith("ready ")
                ? Effect.sleep("200 millis").pipe(
                    Effect.andThen(
                      Effect.sync(() =>
                        process.kill(Number(line.slice("ready ".length)), "SIGTERM"),
                      ),
                    ),
                  )
                : Effect.void,
            ),
            Stream.takeUntil((line) => line.startsWith("exit ")),
            Stream.runCollect,
            Effect.timeout("20 seconds"),
          );
          expect(Array.from(lines).at(-1), Array.from(lines).join("\n")).toBe(`exit ${code}`);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );
});
