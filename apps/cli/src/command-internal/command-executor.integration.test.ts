import { expect, it } from "@effect/vitest";
import { expectTypeOf } from "vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Sink, Stdio } from "effect";

import { RecordTelemetryValue } from "../telemetry/command-telemetry.ts";
import { Argument, Command, Flag } from "effect/cli";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import { Output } from "../shared/output/output.service.ts";
import { MachineErrorContext } from "../shared/output/machine-error-context.service.ts";
import { TerminalResponse } from "../shared/cli/terminal-response.service.ts";
import { mockContextualAnalytics, mockOutput, processEnvLayer } from "../../tests/helpers/mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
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
import { CommandProject, commandProjectLayer } from "./command-project.service.ts";
import { logoutCommand } from "../commands/logout/logout.command.ts";
import type { CommandRuntime } from "../shared/runtime/command-runtime.service.ts";
import type { ProcessControl } from "../shared/runtime/process-control.service.ts";
import {
  CommandExecutor,
  CommandUX,
  commandExecutorLayer,
  withLegacyOutputHandler,
  withManagedHandler,
} from "./command-executor.ts";
import { ExperimentalRequiredError, requiredExperimentalAccess } from "./experimental-gate.ts";
import { AgentFlag, GLOBAL_FLAGS } from "./global-flags.ts";
import { AccessTokenRequiredError } from "../auth/errors.ts";
import { jsonOutputLayer, streamJsonOutputLayer } from "../shared/output/output.layer.ts";

const runtime = Layer.merge(commandExecutorLayer, commandRuntimeLayer(["test"]));
const collaborators = (out: ReturnType<typeof mockOutput>) =>
  buildTestRuntime({
    out,
    api: mockCommandPlatformApi({}),
    cliSettings: mockCommandSettings({ workdir: "/unused" }),
  });

const output = Schema.Struct({ value: Schema.String });

it("requires the handler to return the declared result", () => {
  withManagedHandler({
    config: {},
    output,
    // @ts-expect-error The declared schema requires a string value.
    handler: () => Effect.succeed({ output: { value: 1 } }),
    runtime: { required: Layer.empty, completion: Layer.empty },
  });
});
it("requires explicit and exclusive result ownership", () => {
  const handler = () => Effect.succeed({ output: { value: "done" } });
  const runtime = { required: Layer.empty, completion: Layer.empty };
  // @ts-expect-error Managed declarations must supply an output schema.
  withManagedHandler({ config: {}, handler, runtime });
  // @ts-expect-error Managed declarations must supply the parser config.
  withManagedHandler({ output, handler, runtime });
  // @ts-expect-error Legacy declarations cannot supply an output schema.
  withLegacyOutputHandler({ handler, runtime, output });
  // @ts-expect-error Legacy declarations cannot supply hooks.
  withLegacyOutputHandler({ handler, runtime, hooks: { onResultReady: () => Effect.void } });
  withManagedHandler({
    config: {},
    output,
    handler,
    runtime,
    // @ts-expect-error Hook effects cannot ask for operation services.
    hooks: { onResultReady: () => Effect.asVoid(LinkedProjectCache) },
  });
});

it("requires project tracking services at the command boundary", () => {
  const runtime = { required: Layer.empty, completion: Layer.empty };
  const config = {};
  const resolveProject = () => Effect.succeed("parent");
  const handler = () => Effect.succeed({ output: { value: "done" } });
  type Services =
    | CommandExecutor
    | Stdio.Stdio
    | Output
    | TelemetryState
    | Analytics
    | CommandRuntime
    | ProcessControl;
  const acceptsNoProjectServices = <E>(
    command: Command.Command<"test", typeof config, typeof config, E, Services>,
  ): void => {
    expect(command.name).toBe("test");
  };
  const command = Command.make("test");

  acceptsNoProjectServices(
    // @ts-expect-error Managed declared tracking requires LinkedProjectCache.
    command.pipe(withManagedHandler({ config, output, resolveProject, handler, runtime })),
  );
  acceptsNoProjectServices(
    // @ts-expect-error Legacy declared tracking requires LinkedProjectCache.
    command.pipe(withLegacyOutputHandler({ resolveProject, handler, runtime })),
  );
  const register = () =>
    CommandProject.use((project) => project.register("parent")).pipe(Effect.andThen(handler()));
  acceptsNoProjectServices(
    // @ts-expect-error Late tracking requires CommandProject rather than an executor default.
    command.pipe(withManagedHandler({ config, output, handler: register, runtime })),
  );
  acceptsNoProjectServices(
    // @ts-expect-error Installing CommandProject without its cache still leaves an unmet requirement.
    command.pipe(
      withManagedHandler({
        config,
        output,
        handler: register,
        runtime: { ...runtime, completion: commandProjectLayer },
      }),
    ),
  );

  const cache = mockLinkedProjectCacheTracked().layer;
  acceptsNoProjectServices(
    command.pipe(
      withManagedHandler({
        config,
        output,
        resolveProject,
        handler,
        runtime: { ...runtime, completion: cache },
      }),
    ),
  );
  acceptsNoProjectServices(
    command.pipe(
      withManagedHandler({
        config,
        output,
        handler: register,
        runtime: { ...runtime, completion: commandProjectLayer.pipe(Layer.provide(cache)) },
      }),
    ),
  );
  expectTypeOf<
    Extract<Command.Services<typeof logoutCommand>, LinkedProjectCache | CommandProject>
  >().toBeNever();
});

it.effect.each(["managed", "legacy"] as const)(
  "%s adapter passes parsed flags and the resolved project to the handler",
  (adapter) => {
    const out = mockOutput({ format: "text" });
    const analytics = mockContextualAnalytics();
    const args = ["child", "-m=safe"];
    const runtime = { required: Layer.empty, completion: commandRuntimeLayer(["test"]) };
    const config = {
      ref: Argument.String("ref"),
      mode: Flag.Literals("mode", ["safe"]).pipe(Flag.withAlias("m")),
    };
    const command = Command.make("test", config);
    const configured =
      adapter === "managed"
        ? command.pipe(
            withManagedHandler({
              config,
              output,
              runtime,
              resolveProject: ({ ref }: Command.Command.Config.Infer<typeof config>) =>
                Effect.succeed(`parent-${ref}`),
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
              config,
              runtime,
              resolveProject: ({ ref }: Command.Command.Config.Infer<typeof config>) =>
                Effect.succeedSome(`parent-${ref}`),
              handler: ({ ref }, project) =>
                Output.use((writer) =>
                  writer.raw(`${ref}: ${Option.getOrThrow(project).toUpperCase()}\n`),
                ),
            }),
          );
    return Effect.gen(function* () {
      yield* Command.runWith(configured, { version: "0.0.0-test" })(args);
      expect(out.stdoutText).toBe("child: PARENT-CHILD\n");
      const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
      expect(events).toHaveLength(1);
      expect(events[0]?.properties.flags).toEqual({
        mode: adapter === "managed" ? "safe" : "<redacted>",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          commandExecutorLayer,
          collaborators(out),
          analytics.layer,
          Stdio.layerTest({ args: Effect.succeed(args) }),
        ),
      ),
    );
  },
);

it.effect(
  "records managed flag aliases, choices, and explicitly safe values without leaking free-form input",
  () => {
    const out = mockOutput({ format: "text" });
    const analytics = mockContextualAnalytics();
    const config = {
      migrationVersion: Flag.String("version").pipe(
        Flag.annotate(RecordTelemetryValue, true),
        Flag.withAlias("v"),
      ),
      repairMode: Flag.Literals("status", ["applied", "reverted"]).pipe(Flag.withAlias("s")),
      connectionPassword: Flag.String("password").pipe(Flag.withAlias("p")),
    };
    const command = Command.make("test", config).pipe(
      withManagedHandler({
        config,
        output,
        handler: () => Effect.succeed({ output: { value: "done" } }),
        runtime: { required: Layer.empty, completion: commandRuntimeLayer(["test"]) },
      }),
    );
    const password = "private-test-password";
    const args = ["-v", "20240101000000", "-s", "applied", "-p", password];
    return Effect.gen(function* () {
      yield* Command.runWith(command, { version: "test" })(args);
      const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
      expect(events).toHaveLength(1);
      expect(events[0]?.properties.flags).toEqual({
        version: "20240101000000",
        status: "applied",
        password: "<redacted>",
      });
      expect(JSON.stringify(events[0])).not.toContain(password);
    }).pipe(
      Effect.provide(
        Layer.merge(commandExecutorLayer, collaborators(out)).pipe(
          Layer.merge(analytics.layer),
          Layer.merge(Stdio.layerTest({ args: Effect.succeed(args) })),
        ),
      ),
    );
  },
);

it.effect.each(["managed", "legacy"] as const)(
  "%s propagates resolver failure without entering the handler or caching a ref",
  (adapter) => {
    const cache = mockLinkedProjectCacheTracked();
    const telemetry = mockTelemetryStateTracked();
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
        ? command.pipe(withManagedHandler({ ...declaration, config: {}, output }))
        : command.pipe(
            withLegacyOutputHandler({
              ...declaration,
              handler: () => Effect.asVoid(declaration.handler()),
            }),
          );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Command.runWith(configured, { version: "test" })([]));
      expect(error).toBe(failure);
      expect(entries).toBe(0);
      expect(cache.cacheCount).toBe(0);
      expect(telemetry.flushCount).toBe(adapter === "managed" ? 1 : 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          commandExecutorLayer,
          collaborators(mockOutput({ format: "text" })),
          cache.layer,
          telemetry.layer,
        ),
      ),
    );
  },
);

it.effect.each(["json", "text"] as const)(
  "enforces experimental access before managed acquisition and accounting in %s",
  (format) => {
    const cache = mockLinkedProjectCacheTracked();
    const telemetry = mockTelemetryStateTracked();
    const out = mockOutput({ format });
    const analytics = mockContextualAnalytics();
    let acquisitions = 0;
    let resolutions = 0;
    let entries = 0;
    const required = Layer.effectDiscard(
      Effect.sync(() => {
        acquisitions++;
      }),
    );
    const command = Command.make("test").pipe(
      withManagedHandler({
        config: {},
        output,
        runtime: { required, completion: commandRuntimeLayer(["test"]) },
        resolveProject: () =>
          Effect.sync(() => {
            resolutions++;
            return "parent";
          }),
        handler: () =>
          Effect.sync(() => {
            entries++;
            return { output: { value: "done" } };
          }),
      }),
      requiredExperimentalAccess.enforce,
      Command.withGlobalFlags(GLOBAL_FLAGS),
    );
    const run = Command.runWith(command, { version: "test" });
    const invoke = (args: string[]) => run(args).pipe(Effect.provideService(CliArgs, { args }));
    return Effect.gen(function* () {
      expect(yield* Effect.flip(invoke([]))).toBeInstanceOf(ExperimentalRequiredError);
      expect(out.messages).toEqual([]);
      expect([
        acquisitions,
        resolutions,
        entries,
        cache.cacheCount,
        telemetry.flushCount,
        analytics.captured.length,
      ]).toEqual([0, 0, 0, 0, 0, 0]);
      yield* invoke(["--experimental"]);
      expect([acquisitions, resolutions, entries, cache.cacheCount, telemetry.flushCount]).toEqual([
        1, 1, 1, 1, 1,
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          commandExecutorLayer,
          collaborators(out),
          cache.layer,
          telemetry.layer,
          analytics.layer,
          processEnvLayer({}),
        ),
      ),
    );
  },
);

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
    executor.run({ owner: "executor", config: {}, output, handler }, {}, Layer.empty),
  );

it.effect.each(["json", "stream-json"] as const)(
  "emits the agent signup hint before the managed %s error",
  (format) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const capture = (chunks: string[]) =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        }),
      );
    const stdio = Stdio.layerTest({ stdout: () => capture(stdout), stderr: () => capture(stderr) });
    const writer = format === "json" ? jsonOutputLayer : streamJsonOutputLayer;
    const error = new AccessTokenRequiredError({ message: "Access token not provided." });
    const normalized = { code: "AccessTokenRequiredError", message: error.message };
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
    const hint = expect.stringContaining("https://supabase.com/dashboard/sign-up");

    return Effect.gen(function* () {
      expect(yield* Effect.flip(run(() => Effect.fail(error)))).toBe(error);
      const lines = stdout.join("").trimEnd().split("\n");
      const records = yield* Effect.forEach(lines, (line) => decode(line));
      if (format === "json") {
        expect(records).toEqual([{ _tag: "Error", error: normalized }]);
        expect(stderr.join("")).toEqual(hint);
      } else {
        expect(records).toEqual([
          { type: "log", level: "info", message: hint, timestamp: expect.any(String) },
          { type: "error", error: normalized, timestamp: expect.any(String) },
        ]);
        expect(stderr).toEqual([]);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          runtime.pipe(Layer.provideMerge(collaborators(mockOutput({ format })))),
          writer.pipe(Layer.provideMerge(stdio)),
          Layer.succeed(AgentFlag, "yes"),
          processEnvLayer({}),
        ),
      ),
    );
  },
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

it.effect.each([
  { format: "text", raw: false },
  { format: "json", raw: false },
  { format: "stream-json", raw: false },
  { format: "stream-json", raw: true },
] as const)(
  "awaits required release and the result-ready hook in $format (raw: $raw)",
  ({ format, raw }) => {
    const out = mockOutput({ format });
    let hookCalls = 0;
    return Effect.gen(function* () {
      let tablesBuilt = 0;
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
            config: {},
            output,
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
              onV3ResultEncode: () => (raw ? "exact bytes\n" : undefined),
              onResultReady: ({ hookData: { label: value } }, { ux }) =>
                Effect.gen(function* () {
                  hookCalls++;
                  yield* Deferred.succeed(hookStarted, undefined);
                  yield* Deferred.await(allowHook);
                  yield* ux.writeStdoutLine(`Ready: ${value}`);
                  yield* ux.table(() => {
                    tablesBuilt++;
                    return { headers: ["V"], rows: [[value]] };
                  });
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
        expect(tablesBuilt).toBe(format === "text" ? 1 : 0);
        expect(out.stdoutText).toBe(
          format === "text"
            ? "prefix: Ready: result\n\n  \n   V      \n  --------\n   result \n\n"
            : format === "json"
              ? '{"value":"result"}\n'
              : raw
                ? "exact bytes\n"
                : "",
        );
        expect(out.events).toEqual(
          format === "stream-json" && !raw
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

it.effect.each([
  "flags-parsed rejection",
  "required layer failure",
  "resolver interruption",
  "handler failure",
  "release defect",
  "interruption",
  "hook failure",
] as const)("flushes once without delivering a success result on %s", (outcome) => {
  const out = mockOutput({ format: "json" });
  const error = new Error(outcome);
  const failureCountsAtFlush: number[] = [];
  let hookCalls = 0;
  const required =
    outcome === "release defect"
      ? Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(error)))
      : outcome === "required layer failure"
        ? Layer.effectDiscard(Effect.fail(error))
        : outcome === "flags-parsed rejection"
          ? Layer.effectDiscard(Effect.die("required layer built after rejection"))
          : Layer.empty;
  return Effect.gen(function* () {
    const exit = yield* CommandExecutor.use((executor) =>
      executor.run(
        {
          owner: "executor",
          config: {},
          output,
          resolveProject: () =>
            outcome === "resolver interruption"
              ? Effect.interrupt
              : Effect.succeed(Option.none<string>()),
          handler: () =>
            outcome === "handler failure"
              ? Effect.fail(error)
              : outcome === "interruption"
                ? Effect.interrupt
                : Effect.succeed({ output: { value: "result" } }),
          hooks: {
            onFlagsParsed: () =>
              outcome === "flags-parsed rejection" ? Effect.fail(error) : Effect.void,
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
    if (outcome === "interruption" || outcome === "resolver interruption") {
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } else {
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error);
    }
    expect(hookCalls).toBe(outcome === "hook failure" ? 1 : 0);
    expect(out.stdoutText).toBe("");
    const expectedFailures =
      outcome === "handler failure" || outcome === "flags-parsed rejection" ? 1 : 0;
    expect(out.failures).toHaveLength(expectedFailures);
    expect(failureCountsAtFlush).toEqual([expectedFailures]);
  }).pipe(
    Effect.provideServiceEffect(
      TelemetryState,
      TelemetryState.use((state) =>
        Effect.succeed({
          ...state,
          flush: Effect.sync(() => {
            failureCountsAtFlush.push(out.failures.length);
          }),
        }),
      ),
    ),
    Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
  );
});

it.effect.each([
  { fails: false, resolved: undefined, expected: ["result", "cache discovered", "flush"] },
  { fails: true, resolved: undefined, expected: ["cache discovered", "error", "flush"] },
  { fails: false, resolved: "declared", expected: ["result", "cache declared", "flush"] },
  { fails: true, resolved: "declared", expected: ["error", "cache declared", "flush"] },
])(
  "orders project completion (failure: $fails, resolved: $resolved)",
  ({ fails, resolved, expected }) => {
    const out = mockOutput({ format: "json" });
    const order: string[] = [];
    const failure = new Error("operation failed");
    const observe = (label: string) =>
      Effect.sync(() => {
        order.push(label);
      });
    const handler = Effect.gen(function* () {
      const project = yield* CommandProject;
      yield* project.register("discovered");
      if (fails) return yield* Effect.fail(failure);
      return { output: { value: "done" } };
    });
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            config: {},
            resolveProject: () => Effect.succeed(Option.fromNullishOr(resolved)),
            handler: () => handler,
            output,
          },
          {},
          Layer.empty,
        ),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(fails);
      expect(order).toEqual(expected);
      expect(out.stderrText).toContain("cache warning\n");
    }).pipe(
      Effect.provide(commandProjectLayer),
      Effect.provideService(LinkedProjectCache, {
        cache: (ref) =>
          observe(`cache ${ref}`).pipe(
            Effect.andThen(Output.use((writer) => writer.raw("cache warning\n", "stderr"))),
          ),
      }),
      Effect.updateService(TelemetryState, (state) => ({ ...state, flush: observe("flush") })),
      Effect.updateService(Output, (writer) => ({
        ...writer,
        result: (data) => observe("result").pipe(Effect.andThen(writer.result(data))),
        fail: (error) => observe("error").pipe(Effect.andThen(writer.fail(error))),
      })),
      Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
    );
  },
);

it.effect.each(["text", "json", "stream-json"] as const)(
  "fails without a second error when a v3 raw write stops partway in %s",
  (format) => {
    const out = mockOutput({ format });
    const defect = new Error("stdout write failed");
    let reports = 0;
    let writerDefects = 0;
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            config: {},
            output,
            handler: () => Effect.succeed({ output: { value: "result" } }),
            hooks: { onV3ResultEncode: () => "exact bytes\n" },
          },
          {},
          Layer.empty,
        ),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      expect(out.stdoutText).toBe("exact");
      expect(out.stderrText).toBe("");
      expect(out.failures).toEqual([]);
      expect(out.events).toEqual([]);
      expect(reports).toBe(0);
      expect(writerDefects).toBe(1);
    }).pipe(
      Effect.updateService(Output, (writer) => ({
        ...writer,
        raw: (text, stream) =>
          writer.raw(text.slice(0, 5), stream).pipe(Effect.andThen(Effect.die(defect))),
      })),
      Effect.provideService(TerminalResponse, {
        reportFailure: () =>
          Effect.sync(() => {
            reports++;
          }),
        markAttempt: Effect.void,
        markWriterDefect: Effect.sync(() => {
          writerDefects++;
        }),
      }),
      Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
    );
  },
);

it.effect(
  "preserves the failure cause and reports it once inside the command's error context",
  () => {
    const out = mockOutput({ format: "text" });
    const failure = Object.assign(new Error("Forbidden"), { status: 403, body: "denied" });
    const context = { target: { kind: "linked", project_ref: "abcdefghijklmnopqrst" } };
    // A real cell, empty until the handler sets it, so the report must run after the handler.
    let fields: Record<string, unknown> = {};
    let reports = 0;
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            owner: "executor",
            config: {},
            output,
            handler: () =>
              MachineErrorContext.use((cell) => cell.set(context)).pipe(
                Effect.andThen(Effect.fail(failure)),
              ),
          },
          {},
          Layer.empty,
        ),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure);
      expect(reports).toBe(1);
      expect(fields).toEqual(context);
    }).pipe(
      Effect.provideService(TerminalResponse, {
        reportFailure: (cause) =>
          Effect.gen(function* () {
            reports++;
            expect(Cause.squash(cause)).toBe(failure);
            expect(yield* MachineErrorContext.use((cell) => cell.get)).toEqual(context);
          }),
        markAttempt: Effect.void,
        markWriterDefect: Effect.void,
      }),
      Effect.provideService(MachineErrorContext, {
        get: Effect.sync(() => fields),
        set: (added) =>
          Effect.sync(() => {
            fields = { ...fields, ...added };
          }),
      }),
      Effect.provide(runtime.pipe(Layer.provideMerge(collaborators(out)))),
    );
  },
);

it.effect("caches a registered ref once when the handler is interrupted", () => {
  const out = mockOutput({ format: "json" });
  const cache = mockLinkedProjectCacheTracked();
  const telemetry = mockTelemetryStateTracked();
  return Effect.gen(function* () {
    const registered = yield* Deferred.make<void>();
    const operation = CommandExecutor.use((executor) =>
      executor.run(
        {
          owner: "executor",
          config: {},
          output,
          handler: () =>
            Effect.gen(function* () {
              const project = yield* CommandProject;
              yield* project.register("discovered");
              yield* Deferred.succeed(registered, undefined);
              return yield* Effect.never;
            }),
        },
        {},
        Layer.empty,
      ),
    );
    const fiber = yield* Effect.forkChild(operation);
    yield* Deferred.await(registered);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(cache.cacheCount).toBe(1);
    expect(cache.cachedRef).toBe("discovered");
    expect(out.stdoutText).toBe("");
    expect(telemetry.flushCount).toBe(1);
  }).pipe(
    Effect.provide([
      commandProjectLayer.pipe(Layer.provide(cache.layer)),
      runtime.pipe(Layer.provideMerge(collaborators(out)), Layer.merge(telemetry.layer)),
    ]),
  );
});

it.effect.each(["cache", "flush"] as const)(
  "delivers one result before optional %s fails",
  (failure) => {
    const out = mockOutput({ format: "json" });
    const calls: string[] = [];
    const optional = (step: "cache" | "flush", label: string) =>
      Effect.sync(() => {
        calls.push(`${label}: ${out.stdoutText.trimEnd()}`);
        if (failure === step) throw new Error(`${step} failed`);
      });
    return CommandExecutor.use((executor) =>
      executor.run(
        {
          owner: "executor",
          config: {},
          output,
          resolveProject: () => Effect.succeed("parent"),
          handler: (_flags, _ref) => Effect.succeed({ output: { value: "branch" } }),
        },
        {},
        Layer.empty,
      ),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          expect(calls).toEqual(['cache parent: {"value":"branch"}', 'flush: {"value":"branch"}']);
          expect(out.stdoutText).toBe('{"value":"branch"}\n');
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
