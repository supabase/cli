import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { withoutBunNodeShim } from "../../../tests/helpers/node-path.ts";

const layerPath = JSON.stringify(
  fileURLToPath(new URL("./process-control.layer.ts", import.meta.url)),
);
const servicePath = JSON.stringify(
  fileURLToPath(new URL("./process-control.service.ts", import.meta.url)),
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
        const runtimeArgs = runtime === "node" ? ["--input-type=module"] : [];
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
});
