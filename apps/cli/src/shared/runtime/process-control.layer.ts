import process from "node:process";
import { Effect, Layer } from "effect";

import { ProcessControl, type CliProcessSignal } from "./process-control.service.ts";

const defaultSignals: ReadonlyArray<CliProcessSignal> = ["SIGINT", "SIGTERM"];

// `process.exit` drops output still queued for a pipe whose reader is behind. A zero-length write
// calls back once everything queued before it is written, or fails once the reader has gone. A
// signal gives up on a reader that never drains, since the held signals no longer end the process.
const flushed = (stream: NodeJS.WriteStream) =>
  stream.writableLength === 0 || stream.destroyed
    ? Effect.void
    : Effect.callback<void>((resume) => {
        const done = () => resume(Effect.void);
        stream.once("error", done);
        for (const signal of defaultSignals) process.once(signal, done);
        stream.write("", done);
        return Effect.sync(() => {
          stream.off("error", done);
          for (const signal of defaultSignals) process.off(signal, done);
        });
      });

/**
 * Under Node, a write that meets a closed pipe can report EPIPE on the stream after the write
 * returned, when nothing listens, and an unheard stream error kills the process. With these
 * listeners, a closed stdout fails the next write (`StdoutClosedError`), and a closed stderr only
 * drops diagnostics, including raw writes (`--debug`, warnings) that bypass the output layer.
 */
export const keepClosedPipesNonFatal = () => {
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
};

/**
 * processControlLayer - Node process lifecycle wiring.
 *
 * This layer translates OS signals and shutdown events into Effect values so
 * command code can coordinate cancellation and exit behavior without touching
 * `process` directly.
 */
export const processControlLayer = Layer.sync(ProcessControl, () =>
  ProcessControl.of({
    awaitSignal: (signals = defaultSignals) =>
      Effect.callback<CliProcessSignal>((resume) => {
        const cleanup = () => {
          for (const { signal, listener } of listeners) {
            process.off(signal, listener);
          }
        };

        const listeners = signals.map((signal) => ({
          signal,
          listener: () => {
            cleanup();
            resume(Effect.succeed(signal));
          },
        }));

        for (const { signal, listener } of listeners) {
          process.once(signal, listener);
        }

        return Effect.sync(cleanup);
      }),
    // `awaitShutdown` also listens for stdin closure so piped invocations can terminate cleanly.
    awaitShutdown: Effect.callback<void>((resume) => {
      const onShutdown = () => {
        cleanup();
        resume(Effect.void);
      };

      const cleanup = () => {
        process.off("SIGTERM", onShutdown);
        process.off("SIGINT", onShutdown);
        process.stdin.off("end", onShutdown);
        process.stdin.off("close", onShutdown);
      };

      process.once("SIGTERM", onShutdown);
      process.once("SIGINT", onShutdown);
      if (process.stdin.readable) {
        process.stdin.resume();
        process.stdin.once("end", onShutdown);
        process.stdin.once("close", onShutdown);
      }

      return Effect.sync(cleanup);
    }),
    // No-op listener per signal for the scope's lifetime; see
    // `ProcessControlShape.holdSignals` for why.
    holdSignals: (signals) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const noop = () => {};
          for (const signal of signals) {
            process.on(signal, noop);
          }
          return noop;
        }),
        (noop) =>
          Effect.sync(() => {
            for (const signal of signals) {
              process.removeListener(signal, noop);
            }
          }),
      ).pipe(Effect.asVoid),
    exit: (code: number) =>
      Effect.all([flushed(process.stdout), flushed(process.stderr)]).pipe(
        Effect.andThen(Effect.sync(() => process.exit(code))),
      ),
    setExitCode: (code: number) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    getExitCode: Effect.sync(() => {
      const exitCode = process.exitCode;
      return typeof exitCode === "number" ? exitCode : undefined;
    }),
  }),
);
