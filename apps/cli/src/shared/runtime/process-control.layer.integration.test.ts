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

// A held SIGHUP (docker-run holds it around a child) ends nothing, so output keeps its backpressure
// and is delivered in full. Two megabytes overflow even a pipe buffer the kernel has grown.
const hangupWriter = `import { NodeServices } from "@effect/platform-node";
import { Effect, Stdio } from "effect";
import { writeStdio } from ${outputLayerPath};
import { ProcessControl } from ${servicePath};
import { processControlLayer } from ${layerPath};
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const control = yield* ProcessControl;
  yield* control.holdSignals(["SIGINT", "SIGTERM", "SIGHUP"]);
  process.kill(process.pid, "SIGHUP");
  yield* Effect.sleep("200 millis");
  for (let chunk = 0; chunk < 20; chunk++) yield* writeStdio(stdio, "stdout", "x".repeat(100000));
  yield* control.exit(0);
}).pipe(Effect.scoped);
Effect.runPromise(program.pipe(Effect.provide([processControlLayer, NodeServices.layer])));`;

// Like `runCli`, the writer holds SIGINT and SIGTERM until it exits, so only the flush can give up.
// Direct writes (clack, `--debug`) skip the output layer's wait for delivery, so they are what can
// still be queued at exit, whatever the pipe's capacity. MODE "held" takes the signal while still
// working, then writes a last message through the output layer, as `functions serve` does on
// shutdown; "write" and "drain" take it while that message waits on the pipe; "both" leaves stderr
// queued too. "held" and "drain" fill stdout past the high-water mark, so the message waits for
// `drain` rather than for its delivery.
const stalledWriter = `import { NodeServices } from "@effect/platform-node";
import { writeSync } from "node:fs";
import { Effect, Stdio } from "effect";
import { writeStdio } from ${outputLayerPath};
import { ProcessControl } from ${servicePath};
import { processControlLayer } from ${layerPath};
const fill = (stream, pastHighWaterMark) => {
  const chunk = "x".repeat(4096);
  if (pastHighWaterMark) while (process[stream].write(chunk));
  else while (process[stream].writableLength === 0) process[stream].write(chunk);
};
const mode = process.env.MODE;
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const control = yield* ProcessControl;
  yield* control.holdSignals(["SIGINT", "SIGTERM"]);
  fill("stdout", mode === "held" || mode === "drain");
  if (mode === "both") fill("stderr", false);
  writeSync(3, "ready " + process.pid + "\\n");
  if (mode === "held") yield* Effect.sleep("1 second");
  if (mode !== "after" && mode !== "both") yield* writeStdio(stdio, "stdout", "stopped\\n");
  yield* control.exit(0);
}).pipe(Effect.scoped);
Effect.runPromise(program.pipe(Effect.provide([processControlLayer, NodeServices.layer])));`;

// `functions serve` listens for signals only once started, so a SIGTERM that lands while the root
// hold swallows it, during startup, must still reach that later listener.
const lateListener = `import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { ProcessControl } from ${servicePath};
import { processControlLayer } from ${layerPath};
const program = Effect.gen(function* () {
  const control = yield* ProcessControl;
  yield* control.holdSignals(["SIGINT", "SIGTERM"]);
  process.stdout.write("ready " + process.pid + "\\n");
  yield* Effect.sleep("1 second");
  const outcome = yield* Effect.raceFirst(
    control.awaitSignal().pipe(Effect.map((signal) => "observed " + signal)),
    Effect.sleep("3 seconds").pipe(Effect.as("missed")),
  );
  process.stdout.write(outcome + "\\n");
  yield* control.exit(0);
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

// The reader closes while a write is still queued and nothing is written after it, like a quiet
// `--follow`, so that write must fail itself rather than leave the closure unheard.
const lateClosedWriter = `import { NodeServices } from "@effect/platform-node";
import { writeFileSync } from "node:fs";
import { Effect, Stdio } from "effect";
import { writeStdio } from ${outputLayerPath};
import { keepClosedPipesNonFatal } from ${layerPath};
keepClosedPipesNonFatal();
const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  writeFileSync(process.env.MARKER, "");
  const fill = Effect.gen(function* () {
    while (process.stdout.writableLength === 0) yield* writeStdio(stdio, "stdout", "x".repeat(4096));
  });
  const outcome = yield* fill.pipe(
    Effect.andThen(Effect.sleep("2 seconds")),
    Effect.match({ onFailure: (failure) => failure.reason.cause.code, onSuccess: () => "none" }),
  );
  process.stderr.write("write failure: " + outcome + "\\n");
});
Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)));`;

// The fixtures need a POSIX shell, pipes held by `sh`, and a catchable SIGTERM.
describe.skipIf(process.platform === "win32")("processControlLayer exit", () => {
  it.live.each([
    { runtime: "bun", fixture: "raw", script: writer, bytes: 80000 },
    { runtime: "node", fixture: "raw", script: writer, bytes: 80000 },
    { runtime: "bun", fixture: "after a held SIGHUP", script: hangupWriter, bytes: 2_000_000 },
    { runtime: "node", fixture: "after a held SIGHUP", script: hangupWriter, bytes: 2_000_000 },
  ] as const)(
    "delivers output queued for a slow pipe reader before exiting ($runtime, $fixture)",
    ({ runtime, script, bytes }) =>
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
            ["-c", '"$0" "$@" | { sleep 1; wc -c; }', executable, ...runtimeArgs, "-e", script],
            { cwd: import.meta.dirname },
          ),
        );
        expect(Number(count.trim())).toBe(bytes);
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.live(
    "fails a queued write once its pipe reader closes (node)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const marker = path.join(yield* fs.makeTempDirectoryScoped(), "written");
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // The reader never reads; it exits shortly after the writer's marker appears.
          const output = yield* spawner.string(
            ChildProcess.make(
              "sh",
              [
                "-c",
                'exec 3>&1; { "$0" "$@" 2>&3; echo "exit $?" >&3; : > "$MARKER"; } | { while [ ! -e "$MARKER" ]; do sleep 0.05; done; sleep 0.5; }',
                yield* nodeExecutable,
                "--conditions=@supabase/source",
                "--input-type=module",
                "-e",
                lateClosedWriter,
              ],
              { cwd: import.meta.dirname, env: { MARKER: marker }, extendEnv: true },
            ),
          );
          expect(output.trim().split("\n")).toStrictEqual(["write failure: EPIPE", "exit 0"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  // Bun's sink already waits for `drain` inside the command, where a signal interrupts it.
  it.live.each([
    { mode: "after", when: "during the exit flush" },
    { mode: "held", when: "while held after the command" },
    { mode: "write", when: "while an output write waits for delivery" },
    { mode: "drain", when: "while an output write waits for drain" },
    { mode: "both", when: "while stdout and stderr both wait" },
  ])(
    "exits on one signal $when, past a reader that never drains (node)",
    ({ mode }) =>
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
          expect(Array.from(lines).at(-1), Array.from(lines).join("\n")).toBe("exit 0");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.live.each(["bun", "node"] as const)(
    "lets a listener added after a held SIGTERM observe it (%s)",
    (runtime) =>
      Effect.scoped(
        Effect.gen(function* () {
          const executable = runtime === "bun" ? Bun.which("bun") : yield* nodeExecutable;
          if (!executable) {
            return yield* Effect.die(new Error(`${runtime} executable not found`));
          }
          const runtimeArgs =
            runtime === "node" ? ["--conditions=@supabase/source", "--input-type=module"] : [];
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, [...runtimeArgs, "-e", lateListener], {
              cwd: import.meta.dirname,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "inherit",
            }),
          );
          const lines = yield* child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.tap((line) =>
              line.startsWith("ready ")
                ? Effect.sync(() => process.kill(Number(line.slice("ready ".length)), "SIGTERM"))
                : Effect.void,
            ),
            Stream.runCollect,
            Effect.timeout("20 seconds"),
          );
          expect(Array.from(lines).at(-1)).toBe("observed SIGTERM");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );
});
