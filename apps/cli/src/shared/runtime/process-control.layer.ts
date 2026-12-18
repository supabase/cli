import process from "node:process";
import { Effect, Layer } from "effect";

import { ProcessControl, type CliProcessSignal } from "./process-control.service.ts";

const defaultSignals: ReadonlyArray<CliProcessSignal> = ["SIGINT", "SIGTERM"];

// The first held SIGINT or SIGTERM ends the run, whichever `ProcessControl` instance holds it:
// `runCli` holds both until exit, so a signal can land before a command listens for it (`functions
// serve` listens once started) or after it finished. A held SIGHUP only shields children; it ends nothing.
let terminatedBy: CliProcessSignal | undefined;

const listenForSignal = (signals: ReadonlyArray<CliProcessSignal>) =>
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
  });

const awaitSignal = (signals: ReadonlyArray<CliProcessSignal> = defaultSignals) =>
  Effect.suspend(() =>
    terminatedBy !== undefined && signals.includes(terminatedBy)
      ? Effect.succeed(terminatedBy)
      : listenForSignal(signals),
  );

// `process.exit` drops output still queued for a pipe whose reader is behind. A zero-length write
// calls back once everything queued before it is written, or fails once the reader has gone.
const flushed = (stream: NodeJS.WriteStream) =>
  Effect.suspend(() =>
    stream.writableLength === 0 || stream.destroyed
      ? Effect.void
      : Effect.callback<void>((resume) => {
          const done = () => resume(Effect.void);
          stream.once("error", done);
          stream.write("", done);
          return Effect.sync(() => stream.off("error", done));
        }),
  );

/** Skipped once the run is terminating and abandoned on a signal: the held signals no longer end
 * the process, so a wait on a pipe reader that never drains would otherwise keep it alive. */
export const untilTerminating = <E>(effect: Effect.Effect<void, E>) =>
  Effect.suspend(() =>
    terminatedBy ? Effect.void : Effect.raceFirst(effect, Effect.asVoid(awaitSignal())),
  );

const flushStdio = untilTerminating(
  Effect.all([flushed(process.stdout), flushed(process.stderr)], { concurrency: "unbounded" }),
);

/**
 * Under Node, a write that meets a closed pipe can report EPIPE on the stream after the write
 * returned, when nothing listens, and an unheard stream error kills the process. With these
 * listeners, a closed stdout fails the write waiting on it or the next one (`StdoutClosedError`),
 * and a closed stderr only drops diagnostics, including raw writes that bypass the output layer.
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
    awaitSignal,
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
    // One listener per signal for the scope's lifetime; see `ProcessControlShape.holdSignals`.
    holdSignals: (signals) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const hold = (signal: NodeJS.Signals) => {
            if (defaultSignals.includes(signal as CliProcessSignal)) {
              terminatedBy ??= signal as CliProcessSignal;
            }
          };
          for (const signal of signals) {
            process.on(signal, hold);
          }
          return hold;
        }),
        (hold) =>
          Effect.sync(() => {
            for (const signal of signals) {
              process.removeListener(signal, hold);
            }
          }),
      ).pipe(Effect.asVoid),
    exit: (code: number) => flushStdio.pipe(Effect.andThen(Effect.sync(() => process.exit(code)))),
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
