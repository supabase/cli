import { expect, it } from "@effect/vitest";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";

import { Argument, Command } from "effect/cli";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import { Output } from "../shared/output/output.service.ts";
import { mockOutput } from "../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
} from "../../tests/helpers/command-mocks.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { EventCommandExecuted, PropExitCode } from "../shared/telemetry/event-catalog.ts";
import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../telemetry/telemetry-state.service.ts";
import {
  CommandExecutor,
  CommandByteStream,
  type ByteStreamAdapter,
  CommandUX,
  commandExecutorLayer,
  withLegacyOutputHandler,
  withManagedHandler,
} from "./command-executor.ts";
import { OutputFlag } from "./global-flags.ts";
import { InvalidOutputFormatError } from "./output-formats.ts";

const runtime = Layer.merge(commandExecutorLayer, commandRuntimeLayer(["test"]));
const collaborators = (out: ReturnType<typeof mockOutput>) =>
  buildTestRuntime({
    out,
    api: mockCommandPlatformApi({}),
    cliSettings: mockCommandSettings({ workdir: "/unused" }),
  });

const output = Schema.Struct({ value: Schema.String });
const passthrough: ByteStreamAdapter = ({ deliver }) => Effect.succeed({ write: deliver });

it("requires the handler to return the declared result", () => {
  // @ts-expect-error The declared schema requires a string value.
  withManagedHandler({
    output,
    handler: () => Effect.succeed({ output: { value: 1 } }),
    runtime: { required: Layer.empty, completion: Layer.empty },
  });
});
it("requires explicit and exclusive result ownership", () => {
  const handler = () => Effect.succeed({ output: { value: "done" } });
  const runtime = { required: Layer.empty, completion: Layer.empty };
  withManagedHandler({ handler: () => Effect.void, runtime });
  // @ts-expect-error A managed handler with a schema must return its result.
  withManagedHandler({ output, handler: () => Effect.void, runtime });
  // @ts-expect-error A managed handler without a schema has no result hook.
  withManagedHandler({
    handler: () => Effect.void,
    runtime,
    hooks: { onResultReady: () => Effect.void },
  });
  // @ts-expect-error Legacy declarations cannot supply an output schema.
  withLegacyOutputHandler({ handler, runtime, output });
  // @ts-expect-error Legacy declarations cannot supply hooks.
  withLegacyOutputHandler({ handler, runtime, hooks: { onFailureReady: () => Effect.void } });
  withManagedHandler({
    output,
    handler,
    runtime,
    // @ts-expect-error Hook effects cannot ask for operation services.
    hooks: { onResultReady: () => Effect.asVoid(LinkedProjectCache) },
  });
  withManagedHandler({
    handler: () => Effect.void,
    runtime,
    // @ts-expect-error Failure hooks also cannot ask for operation services.
    hooks: { onFailureReady: () => Effect.asVoid(LinkedProjectCache) },
  });
});

it.effect.each(["managed", "legacy"] as const)(
  "%s adapter passes parsed flags and the resolved project to the handler",
  (adapter) => {
    const out = mockOutput({ format: "text" });
    const runtime = { required: Layer.empty, completion: commandRuntimeLayer(["test"]) };
    const command = Command.make("test", { ref: Argument.String("ref") });
    const configured =
      adapter === "managed"
        ? command.pipe(
            withManagedHandler({
              output,
              runtime,
              resolveProject: ({ ref }: { ref: string }) => Effect.succeed(`parent-${ref}`),
              handler: ({ ref }, project) =>
                CommandUX.use((ux) =>
                  ux
                    .writeStdoutLine(`${ref}: ${project.toUpperCase()}`)
                    .pipe(Effect.as({ output: { value: project } })),
                ),
            }),
          )
        : command.pipe(
            withLegacyOutputHandler({
              runtime,
              resolveProject: ({ ref }: { ref: string }) =>
                Effect.succeed(Option.some(`parent-${ref}`)),
              handler: ({ ref }, project) =>
                Output.use((writer) =>
                  writer.raw(`${ref}: ${Option.getOrThrow(project).toUpperCase()}\n`),
                ),
            }),
          );
    return Effect.gen(function* () {
      yield* Command.runWith(configured, { version: "0.0.0-test" })(["child"]);
      expect(out.stdoutText).toBe("child: PARENT-CHILD\n");
    }).pipe(Effect.provide(Layer.merge(commandExecutorLayer, collaborators(out))));
  },
);

it.effect.each(["managed", "legacy"] as const)(
  "%s propagates resolver failure without entering the handler, caching, or flushing",
  (adapter) => {
    const cache = mockLinkedProjectCacheTracked();
    const telemetry = mockTelemetryStateTracked();
    const out = mockOutput({ format: "text" });
    const failure = new Error("project resolution failed");
    let entries = 0;
    const declaration = {
      runtime: { required: Layer.empty, completion: commandRuntimeLayer(["test"]) },
      resolveProject: () => Effect.fail(failure),
      handler: () => {
        entries++;
        return Effect.succeed({ output: { value: "unexpected" } });
      },
    };
    const command = Command.make("test");
    const configured =
      adapter === "managed"
        ? command.pipe(
            withManagedHandler({
              ...declaration,
              output,
              hooks: {
                onFailureReady: (error, { ux }) => {
                  expect(error).toBe(failure);
                  return ux.writeStderrLine(error.message);
                },
              },
            }),
          )
        : command.pipe(
            withLegacyOutputHandler({
              ...declaration,
              handler: () => Effect.asVoid(declaration.handler()),
            }),
          );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Command.runWith(configured, { version: "test" })([]));
      expect(error).toBe(failure);
      expect(out.stderrText).toBe(adapter === "managed" ? "project resolution failed\n" : "");
      expect(entries).toBe(0);
      expect(cache.cacheCount).toBe(0);
      expect(telemetry.flushCount).toBe(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(commandExecutorLayer, collaborators(out), cache.layer, telemetry.layer),
      ),
    );
  },
);

it.effect("releases required resources before reporting a rejected output flag", () => {
  const out = mockOutput({ format: "text" });
  const events: string[] = [];
  const record = (event: string) => Effect.sync(() => void events.push(event));
  const command = Command.make("test").pipe(
    withManagedHandler({
      output,
      runtime: {
        required: Layer.effectDiscard(
          Effect.acquireRelease(record("acquire"), () => record("release")),
        ),
        completion: commandRuntimeLayer(["test"]),
      },
      handler: () => record("handler").pipe(Effect.as({ output: { value: "unexpected" } })),
      hooks: {
        onFailureReady: (error, { ux }) =>
          record("hook").pipe(Effect.andThen(ux.writeStderrLine(error.message))),
      },
    }),
    Command.withGlobalFlags([OutputFlag]),
  );

  return Effect.gen(function* () {
    const error = yield* Effect.flip(
      Command.runWith(command, { version: "test" })(["-o", "table"]),
    );
    expect(error).toBeInstanceOf(InvalidOutputFormatError);
    expect(out.stderrText).toBe(`${error.message}\n`);
    expect(events).toEqual(["acquire", "release", "hook"]);
  }).pipe(Effect.provide(Layer.merge(commandExecutorLayer, collaborators(out))));
});

it.effect("keeps legacy bytes and waits for scoped release on interruption", () => {
  const out = mockOutput({ format: "stream-json" });
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const releasing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const handler = (...args: [Record<string, never>]) =>
      Effect.gen(function* () {
        expect(args).toEqual([{}]);
        yield* Effect.acquireRelease(Effect.void, () =>
          Deferred.succeed(releasing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Deferred.succeed(released, undefined)),
          ),
        );
        const writer = yield* Output;
        yield* writer.raw("legacy bytes\n");
        yield* Deferred.succeed(ready, undefined);
        return yield* Effect.never;
      });
    const fiber = yield* CommandExecutor.use((executor) =>
      executor.run({ owner: "handler", handler }, {}, Layer.empty),
    ).pipe(Effect.forkChild);
    yield* Effect.gen(function* () {
      yield* Deferred.await(ready);
      const cancel = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
      yield* Deferred.await(releasing);
      expect(out.stdoutText).toBe("legacy bytes\n");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancel);
      expect(yield* Deferred.isDone(released)).toBe(true);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(out.stdoutText).toBe("legacy bytes\n");
      expect(out.messages).toEqual([]);
      expect(out.failures).toEqual([]);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
  }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
});

it.effect.each(["json", "stream-json"] as const)(
  "rejects opening a byte stream with a %s result",
  (format) => {
    const out = mockOutput({ format });
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            output,
            byteStream: () => Effect.die(new Error("Adapter should not be acquired")),
            handler: () =>
              CommandByteStream.use(({ withSink }) =>
                withSink(() => Effect.succeed({ output: { value: "result" } })),
              ),
          },
          {},
          Layer.empty,
        ),
      ).pipe(Effect.exit);
      expect(out.stdoutText).toBe("");
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(
        new Error("Cannot write raw bytes to stdout with a structured machine result."),
      );
    }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
  },
);

it.effect.each(["text", "json", "stream-json"] as const)(
  "forwards binary chunks without framing in %s",
  (format) => {
    const out = mockOutput({ format });
    const first = Uint8Array.of(0, 0xff, 0xf0);
    const second = Uint8Array.of(0x9f, 0x8d, 0x8a);
    const writes: Uint8Array[] = [];
    return Effect.gen(function* () {
      const writer = yield* Output;
      yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            byteStream: passthrough,
            handler: () =>
              CommandByteStream.use(({ withSink }) =>
                withSink((sink) =>
                  Effect.gen(function* () {
                    yield* sink.write(first);
                    expect(writes).toEqual([first]);
                    yield* sink.write(second);
                  }),
                ),
              ),
          },
          {},
          Layer.empty,
        ),
      ).pipe(
        Effect.provideService(Output, {
          ...writer,
          rawBytes: (bytes) => Effect.sync(() => void writes.push(bytes.slice())),
        }),
      );
      expect(writes).toEqual([first, second]);
      expect(out.stdoutText).toBe("");
      expect(out.events).toEqual([]);
    }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
  },
);

it.effect("delivers the supplied adapter's bytes and closes both writers after the attempt", () => {
  const out = mockOutput({ format: "stream-json" });
  return Effect.gen(function* () {
    let deliverAfterClose = Effect.void;
    class AfterStream extends Data.TaggedError("AfterStream") {}
    const error = new AfterStream();
    const exit = yield* CommandExecutor.use((executor) =>
      executor.run(
        {
          owner: "executor",
          byteStream: ({ format, deliver }) =>
            Effect.sync(() => {
              deliverAfterClose = deliver(Uint8Array.of(88));
              return {
                write: (chunk: Uint8Array) =>
                  deliver(Uint8Array.of(format === "stream-json" ? 62 : 63, ...chunk)),
              };
            }),
          handler: () =>
            CommandByteStream.use(({ withSink }) =>
              Effect.gen(function* () {
                const lateWrite = yield* withSink((sink) =>
                  sink.write(Uint8Array.of(65)).pipe(Effect.as(sink.write(Uint8Array.of(88)))),
                );
                for (const write of [lateWrite, deliverAfterClose]) {
                  const closed = yield* Effect.exit(write);
                  expect(Exit.isFailure(closed) && Cause.squash(closed.cause)).toEqual(
                    new Error("Cannot write to a closed byte stream."),
                  );
                }
                return yield* error;
              }),
            ),
        },
        {},
        Layer.empty,
      ),
    ).pipe(Effect.exit);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error);
    expect(out.stdoutText).toBe(">A");
    expect(out.events).toEqual([]);
    expect(out.failures).toEqual([]);
  }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
});

it.effect("interrupts a blocked stdout byte write and waits for handler cleanup", () => {
  const out = mockOutput({ format: "stream-json" });
  return Effect.gen(function* () {
    const writing = yield* Deferred.make<void>();
    const releasing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let advanced = false;
    const writer = yield* Output;
    const fiber = yield* CommandExecutor.use((executor) =>
      executor.run(
        {
          owner: "executor",
          byteStream: passthrough,
          handler: () =>
            Effect.gen(function* () {
              const { withSink } = yield* CommandByteStream;
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(releasing, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                ),
              );
              yield* withSink((sink) => sink.write(Uint8Array.of(65)));
              advanced = true;
            }),
        },
        {},
        Layer.empty,
      ),
    ).pipe(
      Effect.provideService(Output, {
        ...writer,
        rawBytes: (bytes) =>
          writer
            .rawBytes(bytes)
            .pipe(
              Effect.andThen(Deferred.succeed(writing, undefined)),
              Effect.andThen(Effect.never),
            ),
      }),
      Effect.forkChild,
    );
    yield* Effect.gen(function* () {
      yield* Deferred.await(writing);
      const cancel = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
      yield* Deferred.await(releasing);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancel);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(advanced).toBe(false);
      expect(out.stdoutText).toBe("A");
      expect(out.messages).toEqual([]);
      expect(out.failures).toEqual([]);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
  }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
});

it.effect("records legacy output before a required layer release defect escapes", () => {
  const out = mockOutput({ format: "json" });
  const defect = new Error("required layer release failed");
  const events: unknown[] = [];
  const required = Layer.effectDiscard(
    Effect.addFinalizer(() =>
      Effect.sync(() => events.push({ release: true })).pipe(Effect.andThen(Effect.die(defect))),
    ),
  );
  const handler = () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push({ handlerReleased: true })));
      yield* Output.use((writer) => writer.raw('{"legacy":true}\n'));
    });

  return Effect.gen(function* () {
    const exit = yield* CommandExecutor.use((executor) =>
      executor.run({ owner: "handler", handler }, {}, required),
    ).pipe(Effect.exit);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
    expect(out.stdoutText).toBe('{"legacy":true}\n');
    expect(out.failures).toEqual([]);
    expect(events).toEqual([
      { handlerReleased: true },
      { exitCode: 0, stdout: '{"legacy":true}\n' },
      { release: true },
    ]);
  }).pipe(
    Effect.provideServiceEffect(
      Analytics,
      Analytics.use((sink) =>
        Effect.succeed({
          ...sink,
          capture: (event, properties) =>
            Effect.sync(() => {
              if (event === EventCommandExecuted) {
                events.push({ exitCode: properties?.[PropExitCode], stdout: out.stdoutText });
              }
            }),
        }),
      ),
    ),
    Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
  );
});

const run = <E, R>(handler: () => Effect.Effect<{ output: typeof output.Type }, E, R>) =>
  CommandExecutor.use((executor) =>
    executor.run({ owner: "executor", output, handler }, {}, Layer.empty),
  );

it.effect.each(["interrupt", "defect"] as const)("clears a text task once on %s", (outcome) => {
  const out = mockOutput({ format: "text" });
  const defect = new Error("operation failed");
  let clears = 0;
  return Effect.gen(function* () {
    const exit = yield* run(() =>
      CommandUX.use((ux) =>
        ux.task("Working", outcome === "interrupt" ? Effect.interrupt : Effect.die(defect)),
      ),
    ).pipe(Effect.exit);
    expect(clears).toBe(1);
    if (outcome === "interrupt")
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    else expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
  }).pipe(
    Effect.provideServiceEffect(
      Output,
      Output.use((writer) =>
        Effect.succeed({
          ...writer,
          task: (label) =>
            writer.task(label).pipe(
              Effect.map((task) => ({
                ...task,
                clear: Effect.sync(() => {
                  clears++;
                  throw new Error("clear failed");
                }),
              })),
            ),
        }),
      ),
    ),
    Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
  );
});

it.effect.each(["text", "json", "stream-json"] as const)(
  "awaits required release and the result-ready hook in %s",
  (format) => {
    const out = mockOutput({ format });
    let hookCalls = 0;
    return Effect.gen(function* () {
      const releaseStarted = yield* Deferred.make<void>();
      const allowRelease = yield* Deferred.make<void>();
      const hookStarted = yield* Deferred.make<void>();
      const allowHook = yield* Deferred.make<void>();
      const required = Layer.effectDiscard(
        Effect.addFinalizer(() =>
          Deferred.succeed(releaseStarted, undefined).pipe(
            Effect.andThen(Deferred.await(allowRelease)),
          ),
        ),
      );
      const fiber = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            output,
            byteStream: () => Effect.die(new Error("Unused adapter should not be acquired")),
            handler: () =>
              CommandUX.use((ux) =>
                Effect.gen(function* () {
                  yield* ux.writeStderr("Working");
                  yield* ux.writeStderr(" in text mode", { suppressInMachineMode: true });
                  yield* ux.writeStderrLine(".");
                  yield* ux.writeStderrLine("", { suppressInMachineMode: true });
                  yield* ux.writeStdout("prefix: ");
                  return { output: { value: "result" }, hookData: { label: "result" } };
                }),
              ),
            hooks: {
              onResultReady: ({ hookData: { label: value } }, { ux }) =>
                Effect.gen(function* () {
                  hookCalls++;
                  yield* Deferred.succeed(hookStarted, undefined);
                  yield* Deferred.await(allowHook);
                  yield* ux.writeStdoutLine(`Ready: ${value}`);
                }),
            },
          },
          {},
          required,
        ),
      ).pipe(Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Deferred.await(releaseStarted);
        expect(out.stderrText).toBe(format === "text" ? "Working in text mode.\n\n" : "Working.\n");
        const prefix = format === "text" ? "prefix: " : "";
        expect(out.stdoutText).toBe(prefix);
        expect(out.events).toEqual([]);
        expect(hookCalls).toBe(0);
        yield* Deferred.succeed(allowRelease, undefined);
        yield* Deferred.await(hookStarted);
        expect(out.stdoutText).toBe(prefix);
        expect(out.events).toEqual([]);
        yield* Deferred.succeed(allowHook, undefined);
        yield* Fiber.join(fiber);
        expect(hookCalls).toBe(1);
        expect(out.stdoutText).toBe(
          format === "text"
            ? "prefix: Ready: result\n"
            : format === "json"
              ? '{"value":"result"}\n'
              : "",
        );
        expect(out.events).toEqual(
          format === "stream-json"
            ? [{ type: "result", data: { value: "result" }, timestamp: expect.any(String) }]
            : [],
        );
      }).pipe(
        Effect.ensuring(
          Effect.all([
            Deferred.succeed(allowRelease, undefined),
            Deferred.succeed(allowHook, undefined),
          ]),
        ),
      );
    }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
  },
);

it.effect.each(["handler failure", "release defect", "interruption", "hook failure"] as const)(
  "does not deliver a success result on %s",
  (outcome) => {
    const out = mockOutput({ format: "json" });
    const error = new Error(outcome);
    let hookCalls = 0;
    const required =
      outcome === "release defect"
        ? Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(error)))
        : Layer.empty;
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            output,
            handler: () =>
              outcome === "handler failure"
                ? Effect.fail(error)
                : outcome === "interruption"
                  ? Effect.interrupt
                  : Effect.succeed({ output: { value: "result" } }),
            hooks: {
              onResultReady: () =>
                Effect.sync(() => {
                  hookCalls++;
                  throw error;
                }),
            },
          },
          {},
          required,
        ),
      ).pipe(Effect.exit);
      if (outcome === "interruption") {
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      } else {
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error);
      }
      expect(hookCalls).toBe(outcome === "hook failure" ? 1 : 0);
      expect(out.stdoutText).toBe("");
      expect(out.failures).toHaveLength(outcome === "handler failure" ? 1 : 0);
    }).pipe(Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))));
  },
);

it.effect.each([
  { delivery: "structured", failure: "cache" },
  { delivery: "structured", failure: "flush" },
  { delivery: "streamed", failure: "cache" },
  { delivery: "streamed", failure: "flush" },
] as const)(
  "preserves $delivery output and success when optional $failure fails",
  ({ delivery, failure }) => {
    const out = mockOutput({ format: "json" });
    const calls: string[] = [];
    const optional = (step: "cache" | "flush", label: string) =>
      Effect.sync(() => {
        calls.push(`${label}: ${out.stdoutText.trimEnd()}`);
        if (failure === step) throw new Error(`${step} failed`);
      });
    return CommandExecutor.use((executor) =>
      executor.run(
        delivery === "structured"
          ? {
              owner: "executor",
              output,
              resolveProject: () => Effect.succeed("parent"),
              handler: () => Effect.succeed({ output: { value: "branch" } }),
            }
          : {
              owner: "executor",
              resolveProject: () => Effect.succeed("parent"),
              byteStream: passthrough,
              handler: () =>
                CommandByteStream.use(({ withSink }) =>
                  withSink((sink) => sink.write(Uint8Array.of(65))),
                ),
            },
        {},
        Layer.empty,
      ),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          const expected = delivery === "structured" ? '{"value":"branch"}\n' : "A";
          expect(calls).toEqual([
            `cache parent: ${expected.trimEnd()}`,
            `flush: ${expected.trimEnd()}`,
          ]);
          expect(out.stdoutText).toBe(expected);
          expect(out.failures).toEqual([]);
        }),
      ),
      Effect.provideServiceEffect(
        TelemetryState,
        TelemetryState.use((state) =>
          Effect.succeed({ ...state, flush: optional("flush", "flush") }),
        ),
      ),
      Effect.provideServiceEffect(
        LinkedProjectCache,
        LinkedProjectCache.use((cache) =>
          Effect.succeed({ ...cache, cache: (ref) => optional("cache", `cache ${ref}`) }),
        ),
      ),
      Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
    );
  },
);
