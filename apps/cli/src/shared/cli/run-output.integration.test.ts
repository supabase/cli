import { expect, it } from "@effect/vitest";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Runtime,
  Schema,
  Scope,
} from "effect";
import { Command } from "effect/cli";
import process from "node:process";
import { vi } from "vitest";

import { mockAnalytics, mockOutput } from "../../../tests/helpers/mocks.ts";
import {
  mockLinkedProjectCacheLayer,
  mockTelemetryStateLayer,
  useTempWorkdir,
  withEnvVar,
} from "../../../tests/helpers/command-mocks.ts";
import {
  CommandUX,
  commandExecutorLayer,
  withLegacyOutputHandler,
  withManagedHandler,
} from "../../command-internal/command-executor.ts";
import { OutputFormatFlag } from "../../command-internal/global-flags.ts";
import { ReportOnStderrId, StdoutClosedError } from "../output/errors.ts";
import { withJsonErrorHandling } from "../output/json-error-handling.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { Output } from "../output/output.service.ts";
import { commandRuntimeLayer } from "../runtime/command-runtime.layer.ts";
import { ProcessControl } from "../runtime/process-control.service.ts";
import { runCli } from "./run.ts";

const processState = vi.hoisted(() => ({
  control: undefined as ProcessControl["Service"] | undefined,
  output: undefined as Layer.Layer<Output> | undefined,
}));

// @effect-diagnostics-next-line asyncFunction:off -- Vitest loads dependencies in the hoisted factory.
vi.mock("../output/output.layer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../output/output.layer.ts")>();
  return {
    ...original,
    outputLayerFor: (format: Parameters<typeof original.outputLayerFor>[0]) =>
      processState.output ?? original.outputLayerFor(format),
  };
});

// @effect-diagnostics-next-line asyncFunction:off -- Vitest loads dependencies in the hoisted factory.
vi.mock("../runtime/process-control.layer.ts", async () => {
  const { Layer } = await import("effect");
  const { ProcessControl } = await import("../runtime/process-control.service.ts");
  return {
    processControlLayer: Layer.sync(ProcessControl, () => {
      if (processState.control === undefined) throw new Error("Missing test process control");
      return processState.control;
    }),
  };
});

const home = useTempWorkdir("supabase-managed-output-");
const managedError = Object.assign(new Error("managed failure"), { [Runtime.errorExitCode]: 7 });
const report = [expect.objectContaining({ message: "managed failure" })];
const writerDiagnostic = "Failed to write command output.\n";
const result = { value: "done" };
const RequiredResource = Context.Service<string>("test/RequiredResource");

const gate = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const open = Deferred.succeed(release, undefined);
  return {
    hold: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    awaitHeld: Deferred.await(started),
    open,
  };
});

type OutputHarness = ReturnType<typeof mockOutput>;

const runCommand = (options: {
  readonly owner?: "managed" | "legacy" | "legacy baseline";
  readonly byteStreamHandler?: Effect.Effect<void, Error, CommandUX | Scope.Scope | string>;
  readonly handler?: Effect.Effect<
    typeof result,
    Error,
    ProcessControl | Scope.Scope | Output | string
  >;
  readonly required?: Layer.Layer<string, Error>;
  readonly out: OutputHarness;
  readonly analytics?: ReturnType<typeof mockAnalytics>;
  readonly format?: "text" | "json";
  readonly writer?: Layer.Layer<Output>;
  readonly flush?: Effect.Effect<void>;
  readonly signal?: "SIGINT" | "SIGTERM";
  readonly beforeDrain?: Effect.Effect<void>;
  readonly finishDrain?: Effect.Effect<void>;
  readonly duringDrain?: (signal: Effect.Effect<void>) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const { out, format = "json", writer = out.layer } = options;
    const drain = yield* gate;
    const signal = yield* Deferred.make<"SIGINT" | "SIGTERM">();
    const signalWon = yield* Deferred.make<void>();
    const attempts: number[] = [];
    let exitCode: number | undefined;
    const handler = () => options.handler ?? Effect.succeed(result);
    const byteStreamHandler = options.byteStreamHandler;
    const runtime = {
      required: options.required ?? Layer.succeed(RequiredResource, "done"),
      completion: Layer.mergeAll(
        writer,
        commandExecutorLayer,
        mockLinkedProjectCacheLayer,
        Layer.effect(
          TelemetryState,
          Effect.map(TelemetryState, (state) => ({
            ...state,
            flush: options.flush ?? state.flush,
          })),
        ).pipe(Layer.provide(mockTelemetryStateLayer)),
        commandRuntimeLayer(["test"]),
      ),
    };
    const command = Command.make("supabase").pipe(Command.withGlobalFlags([OutputFormatFlag]));
    const root =
      byteStreamHandler !== undefined
        ? command.pipe(
            withManagedHandler({
              runtime,
              handler: () => byteStreamHandler,
            }),
          )
        : options.owner === "legacy baseline"
          ? command.pipe(
              Command.withHandler(() =>
                handler().pipe(Effect.scoped, withCommandTelemetry({}), withJsonErrorHandling),
              ),
              Command.provide(Layer.merge(runtime.required, runtime.completion)),
            )
          : options.owner === "legacy"
            ? command.pipe(withLegacyOutputHandler({ handler, runtime }))
            : command.pipe(
                withManagedHandler({
                  output: Schema.Struct({ value: Schema.String }),
                  handler: () => Effect.map(handler(), (output) => ({ output })),
                  runtime,
                }),
              );
    const argv = process.argv;
    process.argv = [argv[0] ?? "bun", "supabase", "--output-format", format];
    processState.output = writer;
    processState.control = ProcessControl.of({
      awaitSignal: () => Deferred.await(signal),
      awaitShutdown: Effect.never,
      // The runner holds SIGHUP only after its signal race chooses the signal branch.
      holdSignals: (signals) =>
        signals.includes("SIGHUP")
          ? Deferred.succeed(signalWon, undefined).pipe(Effect.asVoid)
          : Effect.void,
      setExitCode: (code) =>
        Effect.sync(() => {
          exitCode = code;
        }),
      getExitCode: Effect.sync(() => exitCode),
      exit: (code) => Effect.sync(() => attempts.push(code)).pipe(Effect.andThen(Effect.interrupt)),
    });
    try {
      const run = withEnvVar(
        "SUPABASE_HOME",
        home.current,
        runCli(root, {
          agentDefaultOutputFormat: "json",
          analyticsLayer: Layer.merge(
            (options.analytics ?? mockAnalytics()).layer,
            Layer.effectDiscard(
              Effect.addFinalizer(() =>
                drain.hold.pipe(Effect.andThen(options.finishDrain ?? Effect.void)),
              ),
            ),
          ),
        }),
      ).pipe(Effect.exit);
      const exit = yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* run.pipe(Effect.forkScoped);
          yield* Effect.gen(function* () {
            yield* options.beforeDrain ?? Effect.void;
            yield* drain.awaitHeld;
            expect(attempts).toEqual([]);
            yield* (
              options.duringDrain?.(
                Deferred.succeed(signal, options.signal ?? "SIGINT").pipe(
                  Effect.andThen(Deferred.await(signalWon)),
                ),
              ) ?? Effect.void
            );
          }).pipe(Effect.ensuring(drain.open));
          return yield* Fiber.join(fiber);
        }),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      return attempts;
    } finally {
      process.argv = argv;
      processState.control = undefined;
      processState.output = undefined;
    }
  });

it.live.each(["closed stdout", "failed writer", "release defect", "acquisition failure"] as const)(
  "preserves legacy root failure routing for %s",
  (scenario) =>
    Effect.gen(function* () {
      const observe = (owner: "legacy baseline" | "legacy") =>
        Effect.gen(function* () {
          const out = mockOutput({ format: "json" });
          const phases: string[][] = [];
          const writer = Layer.effect(
            Output,
            Effect.map(Output, (output) => ({
              ...output,
              fail: (error) =>
                output
                  .fail(error)
                  .pipe(
                    Effect.andThen(
                      error.message !== managedError.message
                        ? Effect.void
                        : scenario === "closed stdout"
                          ? Effect.die(new StdoutClosedError())
                          : scenario === "failed writer"
                            ? Effect.die(new Error("stdout write failed"))
                            : Effect.void,
                    ),
                  ),
            })),
          ).pipe(Layer.provide(out.layer));
          const attempts = yield* runCommand({
            owner,
            out,
            writer,
            required:
              scenario === "acquisition failure"
                ? Layer.effect(RequiredResource, Effect.fail(managedError))
                : undefined,
            handler:
              scenario === "release defect"
                ? Effect.gen(function* () {
                    const output = yield* Output;
                    yield* Effect.addFinalizer(() => Effect.die(managedError));
                    yield* output.raw('{"legacy":true}\n');
                    return result;
                  })
                : Effect.fail(managedError),
            duringDrain: () =>
              Effect.sync(() => phases.push(out.failures.map(({ message }) => message))),
          });
          return {
            attempts,
            stdout: out.stdoutText,
            stderr: out.stderrText,
            phases,
            failures: out.failures.map(({ message }) => message),
          };
        });
      const baseline = yield* observe("legacy baseline");
      expect(baseline).toEqual({
        attempts: [scenario === "failed writer" ? 1 : 7],
        stdout: scenario === "release defect" ? '{"legacy":true}\n' : "",
        stderr: "",
        phases: [
          scenario === "closed stdout" || scenario === "failed writer" ? ["managed failure"] : [],
        ],
        failures:
          scenario === "failed writer"
            ? ["managed failure", "stdout write failed"]
            : ["managed failure"],
      });
      expect(yield* observe("legacy")).toEqual(baseline);
    }),
);

it.live.each([
  "before output",
  "partial output",
  "release defect",
  "closed stdout",
  "failed writer",
] as const)("routes managed void handler failure after cleanup: %s", (scenario) =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const release = yield* gate;
    const events: string[] = [];
    const writer = Layer.effect(
      Output,
      Output.use((output) =>
        Effect.succeed({
          ...output,
          rawBytes: (bytes, stream) =>
            Effect.gen(function* () {
              expect(events).toEqual(["acquired"]);
              if (scenario === "closed stdout") return yield* Effect.die(new StdoutClosedError());
              yield* output.rawBytes(bytes, stream);
              if (scenario === "failed writer")
                return yield* Effect.die(new Error("stdout unavailable"));
            }),
        }),
      ),
    ).pipe(Layer.provide(out.layer));
    const partial = scenario !== "before output" && scenario !== "closed stdout";
    const attempts = yield* runCommand({
      out,
      writer,
      required: Layer.effect(
        RequiredResource,
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push("acquired");
            return "SQL\n";
          }),
          () =>
            release.hold.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  events.push("required released");
                }),
              ),
              Effect.andThen(
                scenario === "release defect" ? Effect.die(managedError) : Effect.void,
              ),
            ),
        ),
      ),
      byteStreamHandler: Effect.gen(function* () {
        const { writeStderrLine, withByteSink } = yield* CommandUX;
        if (scenario === "before output") yield* writeStderrLine("handler progress");
        const chunk = yield* RequiredResource;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            events.push("handler released");
          }),
        );
        yield* withByteSink((sink) =>
          sink.write(
            scenario === "before output" ? new Uint8Array(0) : new TextEncoder().encode(chunk),
          ),
        );
        if (scenario === "before output" || scenario === "partial output")
          return yield* Effect.fail(managedError);
      }),
      beforeDrain: Effect.gen(function* () {
        yield* release.awaitHeld;
        expect(out.stdoutText).toBe(partial ? "SQL\n" : "");
        expect(out.failures).toEqual([]);
        expect(out.stderrText).toBe(scenario === "before output" ? "handler progress\n" : "");
        expect(events).toEqual(["acquired", "handler released"]);
      }).pipe(Effect.ensuring(release.open)),
    });
    expect(events).toEqual(["acquired", "handler released", "required released"]);
    expect(out.stdoutText).toBe(partial ? "SQL\n" : "");
    expect(out.failures).toEqual(scenario === "before output" ? report : []);
    expect(out.stderrText).toBe(
      scenario === "failed writer"
        ? writerDiagnostic
        : scenario === "partial output" || scenario === "release defect"
          ? "managed failure\n"
          : scenario === "before output"
            ? "handler progress\n"
            : "",
    );
    expect(attempts).toEqual([
      scenario === "closed stdout" ? 0 : scenario === "failed writer" ? 1 : 7,
    ]);
  }),
);

it.live("releases required services before writing a machine result", () =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const release = yield* gate;
    const attempts = yield* runCommand({
      out,
      handler: Effect.map(RequiredResource, (value) => ({ value })),
      required: Layer.effect(
        RequiredResource,
        Effect.acquireRelease(Effect.succeed("done"), () => release.hold),
      ),
      beforeDrain: Effect.gen(function* () {
        yield* release.awaitHeld;
        expect(out.stdoutText).toBe("");
      }).pipe(Effect.ensuring(release.open)),
      duringDrain: () => Effect.sync(() => expect(out.failures).toEqual([])).pipe(Effect.asVoid),
    });
    expect(out.stdoutText).toBe('{"value":"done"}\n');
    expect(out.failures).toEqual([]);
    expect(attempts).toEqual([0]);
  }),
);

it.live.each(["json", "text"] as const)(
  "reports a typed %s failure before telemetry flush",
  (format) =>
    Effect.gen(function* () {
      const out = mockOutput({ format });
      const flush = yield* gate;
      const attempts = yield* runCommand({
        out,
        format,
        handler: Effect.fail(managedError),
        flush: flush.hold,
        beforeDrain: flush.awaitHeld.pipe(
          Effect.andThen(() =>
            Effect.sync(() => {
              expect(out.failures).toEqual(report);
            }),
          ),
          Effect.ensuring(flush.open),
        ),
      });
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toBe("");
      expect(out.failures).toEqual(report);
      expect(attempts).toEqual([7]);
    }),
);

it.live.each(["json", "text"] as const)(
  "reports a %s failure that declares the stderr report exactly once",
  (format) =>
    Effect.gen(function* () {
      const out = mockOutput({ format });
      const declared = Object.assign(new Error("managed failure"), {
        [Runtime.errorExitCode]: 7,
        [ReportOnStderrId]: true,
      });
      const attempts = yield* runCommand({ out, format, handler: Effect.fail(declared) });
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toBe(format === "json" ? "managed failure\n" : "");
      expect(out.failures).toEqual(format === "json" ? [] : report);
      expect(attempts).toEqual([7]);
    }),
);

it.live.each(["SIGINT", "SIGTERM"] as const)(
  "keeps the text diagnostic if %s wins during the analytics drain",
  (signal) =>
    Effect.gen(function* () {
      const out = mockOutput({ format: "text" });
      const attempts = yield* runCommand({
        out,
        format: "text",
        handler: Effect.fail(managedError),
        signal,
        duringDrain: (interrupt) => interrupt,
      });
      expect(attempts).toEqual([130]);
      expect(out.failures).toEqual(report);
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toBe("");
    }),
);

it.live.each([
  { name: "closed stdout", defect: new StdoutClosedError(), stderr: "", code: 7 },
  {
    name: "full stdout",
    defect: Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
    stderr: writerDiagnostic,
    code: 1,
  },
  {
    name: "a writer defect with a requested exit code",
    defect: Object.assign(new Error("stdout write failed"), { [Runtime.errorExitCode]: 9 }),
    stderr: writerDiagnostic,
    code: 9,
  },
])("does not retry the machine error writer on $name", ({ defect, stderr, code }) =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const analytics = mockAnalytics();
    const writer = Layer.effect(
      Output,
      Effect.map(Output, (output) => ({
        ...output,
        fail: (error) => output.fail(error).pipe(Effect.andThen(Effect.die(defect))),
      })),
    ).pipe(Layer.provide(out.layer));
    const attempts = yield* runCommand({
      out,
      analytics,
      writer,
      handler: Effect.fail(managedError),
      duringDrain: () =>
        Effect.sync(() => {
          expect(out.failures).toEqual(report);
          expect(out.stderrText).toBe("");
        }),
    });
    expect(out.stdoutText).toBe("");
    expect(out.failures).toEqual(report);
    expect(out.stderrText).toBe(stderr);
    expect(attempts).toEqual([code]);
    expect(analytics.captured).toContainEqual(
      expect.objectContaining({
        event: "cli_command_executed",
        properties: expect.objectContaining({ exit_code: 1, error_fingerprint: "error:unknown" }),
      }),
    );
  }),
);

it.live("reports a failed JSON write on stderr when the managed handler dies", () =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const writer = Layer.effect(
      Output,
      Effect.map(Output, (output) => ({
        ...output,
        fail: (error) => output.fail(error).pipe(Effect.andThen(Effect.die(managedError))),
      })),
    ).pipe(Layer.provide(out.layer));
    const attempts = yield* runCommand({
      out,
      writer,
      handler: Effect.die(new Error("unexpected")),
    });
    expect(out.failures).toHaveLength(1);
    expect(attempts).toEqual([7]);
    expect(out.stderrText).toBe(writerDiagnostic);
  }),
);

it.live.each(["working", "failing"] as const)(
  "keeps a partial machine result and its exit code with %s stderr",
  (stderr) =>
    Effect.gen(function* () {
      const out = mockOutput({ format: "json" });
      const diagnosticAttempts: string[] = [];
      const writer = Layer.effect(
        Output,
        Effect.map(Output, (output) => ({
          ...output,
          result: () => output.raw('{"value":').pipe(Effect.andThen(Effect.die(managedError))),
          raw: (text, stream) => {
            if (stream !== "stderr") return output.raw(text, stream);
            diagnosticAttempts.push(text);
            return stderr === "working"
              ? output.raw(text, stream)
              : Effect.die(new Error("stderr unavailable"));
          },
        })),
      ).pipe(Layer.provide(out.layer));
      const attempts = yield* runCommand({
        out,
        writer,
        handler: Effect.succeed(result),
        duringDrain: () =>
          Effect.sync(() => {
            expect(out.failures).toEqual([]);
            expect(out.stderrText).toBe("");
          }),
      });
      expect(out.stdoutText).toBe('{"value":');
      expect(out.failures).toEqual([]);
      expect(diagnosticAttempts).toEqual([writerDiagnostic]);
      expect(out.stderrText).toBe(stderr === "working" ? writerDiagnostic : "");
      expect(attempts).toEqual([7]);
    }),
);

it.live("does not label an analytics release defect as a writer defect after a result", () =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const attempts = yield* runCommand({
      out,
      handler: Effect.succeed(result),
      finishDrain: Effect.die(managedError),
    });
    expect(out.stdoutText).toBe('{"value":"done"}\n');
    expect(out.failures).toEqual([]);
    expect(out.stderrText).toBe("");
    expect(attempts).toEqual([7]);
  }),
);

it.live("preserves a cleanup warning exit code and still writes the result", () =>
  Effect.gen(function* () {
    const out = mockOutput({ format: "json" });
    const attempts = yield* runCommand({
      out,
      handler: Effect.gen(function* () {
        const control = yield* ProcessControl;
        const writer = yield* Output;
        yield* Effect.addFinalizer(() =>
          writer
            .raw("Cleanup warning: restoration rejected\n", "stderr")
            .pipe(Effect.andThen(control.setExitCode(1))),
        );
        return result;
      }),
      duringDrain: () =>
        Effect.sync(() => {
          expect(out.failures).toEqual([]);
        }),
    });
    expect(out.stderrText).toBe("Cleanup warning: restoration rejected\n");
    expect(out.stdoutText).toBe('{"value":"done"}\n');
    expect(out.failures).toEqual([]);
    expect(attempts).toEqual([1]);
  }),
);

it.live.each(["handler finalizer", "required service release"] as const)(
  "reports a %s defect as a command failure before the drain",
  (phase) =>
    Effect.gen(function* () {
      const out = mockOutput({ format: "json" });
      const die = Effect.die(managedError);
      const attempts = yield* runCommand({
        out,
        required: Layer.effect(
          RequiredResource,
          Effect.acquireRelease(Effect.succeed("done"), () =>
            phase === "required service release" ? die : Effect.void,
          ),
        ),
        handler: (phase === "handler finalizer"
          ? Effect.addFinalizer(() => die)
          : Effect.void
        ).pipe(Effect.as(result)),
        duringDrain: () =>
          Effect.sync(() => {
            expect(out.failures).toEqual(report);
          }),
      });
      expect(out.failures).toEqual(report);
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toBe("");
      expect(attempts).toEqual([7]);
    }),
);
