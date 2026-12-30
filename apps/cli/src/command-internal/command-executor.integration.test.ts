import { expect, it } from "@effect/vitest";
import { expectTypeOf } from "vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Sink, Stdio } from "effect";

import { RecordTelemetryValue } from "../telemetry/command-telemetry.ts";
import { Argument, Command, Flag } from "effect/cli";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import { Output } from "../shared/output/output.service.ts";
import { MachineErrorContext } from "../shared/output/machine-error-context.service.ts";
import { TerminalResponse } from "../shared/cli/terminal-response.service.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  processEnvLayer,
} from "../../tests/helpers/mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import {
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
} from "../../tests/helpers/command-mocks.ts";
import { AiTool } from "../shared/telemetry/ai-tool.service.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { EventCommandExecuted, PropExitCode } from "../shared/telemetry/event-catalog.ts";
import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../telemetry/telemetry-state.service.ts";
import { CommandProject, commandProjectLayer } from "./command-project.service.ts";
import { startDelivery } from "../commands/start/start.command.ts";
import { stopDelivery } from "../commands/stop/stop.command.ts";
import { statusDelivery } from "../commands/status/status.command.ts";
import { logoutCommand } from "../commands/logout/logout.command.ts";
import type { CommandRuntime } from "../shared/runtime/command-runtime.service.ts";
import { StdoutClosedError } from "../shared/output/errors.ts";
import { ProcessControl } from "../shared/runtime/process-control.service.ts";
import {
  CommandExecutor,
  CommandUX,
  ManagedExit,
  commandExecutorLayer,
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
it("requires an output schema, parser config, and service-free result hooks", () => {
  const handler = () => Effect.succeed({ output: { value: "done" } });
  const runtime = { required: Layer.empty, completion: Layer.empty };
  // @ts-expect-error Managed declarations must supply an output schema.
  withManagedHandler({ config: {}, handler, runtime });
  // @ts-expect-error Managed declarations must supply the parser config.
  withManagedHandler({ output, handler, runtime });
  withManagedHandler({
    config: {},
    output,
    handler,
    runtime,
    // @ts-expect-error Hook effects cannot ask for operation services.
    hooks: { onResultReady: () => Effect.asVoid(LinkedProjectCache) },
  });
});

class ReportExit extends Schema.TaggedError<ReportExit, { readonly brand: unique symbol }>()(
  "ReportExit",
  {},
) {}

it("infers only defined exit reasons from managed results", () => {
  const data = { value: "done" };
  const normal = { output: data };
  const annotated: { output: typeof data; exit?: ManagedExit<ReportExit> } = normal;
  const conditional = (includeReason: boolean) =>
    includeReason
      ? { ...normal, exit: ManagedExit.failure(new ReportExit()) }
      : { ...normal, exit: ManagedExit.report(2) };
  const config = {};
  const declaration = { config, output };
  const omitted = () => Effect.succeed(normal);
  const undefinedReason = () => Effect.succeed({ ...normal, exit: undefined });
  const report = () => Effect.succeed({ ...normal, exit: ManagedExit.report(1) });
  const invalid = () => Effect.succeed({ ...normal, exit: { _tag: "Report", code: 2 as const } });
  const optionalReason = () => Effect.succeed(annotated);
  const unionReason = () => Effect.succeed(conditional(true));

  const execute = (executor: CommandExecutor["Service"]) => ({
    normal: executor.run({ ...declaration, handler: omitted }, {}, Layer.empty),
    report: executor.run({ ...declaration, handler: report }, {}, Layer.empty),
    // @ts-expect-error An exit must have a literal discriminant.
    invalid: executor.run({ ...declaration, handler: invalid }, {}, Layer.empty),
    undefinedReason: executor.run({ ...declaration, handler: undefinedReason }, {}, Layer.empty),
    optionalReason: executor.run({ ...declaration, handler: optionalReason }, {}, Layer.empty),
    unionReason: executor.run({ ...declaration, handler: unionReason }, {}, Layer.empty),
  });
  type Runs = ReturnType<typeof execute>;
  type RunError = Effect.Error<Runs["normal"]>;
  expectTypeOf<RunError>().not.toBeUnknown();
  expectTypeOf<Extract<RunError, ReportExit>>().toBeNever();
  expectTypeOf<Effect.Error<Runs["report"]>>().toEqualTypeOf<RunError>();
  expectTypeOf<Effect.Error<Runs["undefinedReason"]>>().toEqualTypeOf<RunError>();
  expectTypeOf<Effect.Error<Runs["optionalReason"]>>().toEqualTypeOf<RunError | ReportExit>();
  expectTypeOf<Effect.Error<Runs["unionReason"]>>().toEqualTypeOf<RunError | ReportExit>();

  const command = Command.make("test");
  const runtime = { required: Layer.empty, completion: Layer.empty };
  const plain = command.pipe(withManagedHandler({ ...declaration, runtime, handler: omitted }));
  const annotatedCommand = command.pipe(
    withManagedHandler({ ...declaration, runtime, handler: optionalReason }),
  );
  expectTypeOf<Command.Error<typeof plain>>().toEqualTypeOf<RunError>();
  expectTypeOf<Command.Error<typeof annotatedCommand>>().toEqualTypeOf<RunError | ReportExit>();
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

it.effect("passes parsed flags and the resolved project to the handler", () => {
  const out = mockOutput({ format: "text" });
  const analytics = mockContextualAnalytics();
  const args = ["child", "-m=safe"];
  const runtime = { required: Layer.empty, completion: commandRuntimeLayer(["test"]) };
  const config = {
    ref: Argument.String("ref"),
    mode: Flag.Literals("mode", ["safe"]).pipe(Flag.withAlias("m")),
  };
  const command = Command.make("test", config);
  const configured = command.pipe(
    withManagedHandler({
      config,
      output,
      runtime,
      resolveProject: ({ ref }: Command.Command.Config.Infer<typeof config>) =>
        Effect.succeed(`parent-${ref}`),
      handler: ({ ref }, project) =>
        CommandUX.use((ux) =>
          ux
            .writeStdoutLine(() => `${ref}: ${project.toUpperCase()}`)
            .pipe(Effect.as({ output: { value: project } })),
        ),
    }),
  );
  return Effect.gen(function* () {
    yield* Command.runWith(configured, { version: "0.0.0-test" })(args);
    expect(out.stdoutText).toBe("child: PARENT-CHILD\n");
    const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
    expect(events).toHaveLength(1);
    expect(events[0]?.properties.flags).toEqual({
      mode: "safe",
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
});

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

it.effect.each([
  {
    name: "start",
    delivery: startDelivery,
    args: ["-x", "studio", "--ignore-health-check"],
    expected: { exclude: "<redacted>", "ignore-health-check": true },
  },
  {
    name: "stop",
    delivery: stopDelivery,
    args: ["--project-id", "private-project", "--no-backup"],
    expected: { "project-id": "<redacted>", "no-backup": true },
  },
  {
    name: "status",
    delivery: statusDelivery,
    args: ["--override-name", "api.url=PRIVATE", "--exclude", "studio"],
    expected: { "override-name": "<redacted>", exclude: "<redacted>" },
  },
])(
  "preserves $name flag telemetry without running the local stack",
  ({ name, delivery, args, expected }) => {
    const analytics = mockContextualAnalytics();
    const config = delivery.config;
    const command = Command.make(name, config).pipe(
      withManagedHandler({
        config,
        output,
        handler: () => Effect.succeed({ output: { value: "done" } }),
        runtime: { required: Layer.empty, completion: commandRuntimeLayer([name]) },
      }),
    );
    return Effect.gen(function* () {
      yield* Command.runWith(command, { version: "test" })(args);
      const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
      expect(events.map(({ properties }) => properties.flags)).toEqual([expected]);
    }).pipe(
      Effect.provide(
        Layer.merge(commandExecutorLayer, collaborators(mockOutput({ format: "text" }))).pipe(
          Layer.merge(analytics.layer),
          Layer.merge(Stdio.layerTest({ args: Effect.succeed(args) })),
        ),
      ),
    );
  },
);

it.effect("propagates resolver failure without entering the handler or caching a ref", () => {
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
  const configured = command.pipe(withManagedHandler({ ...declaration, config: {}, output }));
  return Effect.gen(function* () {
    const error = yield* Effect.flip(Command.runWith(configured, { version: "test" })([]));
    expect(error).toBe(failure);
    expect(entries).toBe(0);
    expect(cache.cacheCount).toBe(0);
    expect(telemetry.flushCount).toBe(1);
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
});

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

const missingToken = () => new AccessTokenRequiredError({ message: "Access token not provided." });

const failingCommand = (options: {
  readonly failsIn: "required layer" | "handler";
  readonly failure: AccessTokenRequiredError;
}) => {
  const config = {
    name: Flag.String("name").pipe(Flag.optional),
    version: Flag.String("version").pipe(Flag.annotate(RecordTelemetryValue, true), Flag.optional),
  };
  const declaration = {
    config,
    runtime: {
      required:
        options.failsIn === "required layer"
          ? Layer.effectDiscard(Effect.fail(options.failure))
          : Layer.empty,
      completion: commandRuntimeLayer(["projects", "list"]),
    },
  };
  return Command.make("list", config).pipe(
    withManagedHandler({ ...declaration, output, handler: () => Effect.fail(options.failure) }),
  );
};

it.effect.each(["required layer", "handler"] as const)(
  "records a %s failure once, as the command that ran",
  (failsIn) => {
    const out = mockOutput({ format: "text" });
    const analytics = mockContextualAnalytics();
    const failure = missingToken();
    const args = ["--name", "private-name", "--version", "20240101000000"];
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Command.runWith(failingCommand({ failsIn, failure }), { version: "test" })(args),
      );
      expect(error).toBe(failure);
      const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
      expect(events).toHaveLength(1);
      expect(events[0]?.properties).toMatchObject({
        command: "projects list",
        command_run_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        flags: {
          name: "<redacted>",
          version: "20240101000000",
        },
        [PropExitCode]: 1,
        error_fingerprint: "tag:AccessTokenRequiredError",
      });
      if (failsIn === "required layer") expect([out.messages, out.failures]).toEqual([[], []]);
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

it.effect.each(["auto", "no"] as const)(
  "respects --agent=%s for a detected agent when required services fail to load",
  (agent) => {
    const out = mockOutput({ format: "text" });
    const failure = missingToken();
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Command.runWith(failingCommand({ failsIn: "required layer", failure }), {
          version: "test",
        })([]),
      );
      expect(error).toBe(failure);
      expect(out.stderrText).toEqual(
        agent === "auto" ? expect.stringContaining("https://supabase.com/dashboard/sign-up") : "",
      );
      expect(out.stdoutText).toBe("");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          commandExecutorLayer,
          collaborators(out),
          Layer.succeed(AgentFlag, agent),
          Layer.succeed(AiTool, { name: Option.some("test") }),
          Stdio.layerTest({ args: Effect.succeed([]) }),
        ),
      ),
    );
  },
);

it.effect("records the required layer failure when the output flag would be rejected too", () => {
  const analytics = mockContextualAnalytics();
  const failure = missingToken();
  const out = mockOutput({ format: "text" });
  return Effect.gen(function* () {
    const error = yield* Effect.flip(
      Command.runWith(failingCommand({ failsIn: "required layer", failure }), {
        version: "test",
      })([]),
    );
    expect(error).toBe(failure);
    expect(analytics.captured.map(({ properties }) => properties.error_fingerprint)).toEqual([
      "tag:AccessTokenRequiredError",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        commandExecutorLayer,
        buildTestRuntime({
          out,
          api: mockCommandPlatformApi({}),
          cliSettings: mockCommandSettings({ workdir: "/unused" }),
          // A `db query` format, outside the resource formats this command accepts.
          outputFlag: Option.some("csv"),
        }),
        analytics.layer,
      ),
    ),
  );
});

const run = <E, R>(handler: () => Effect.Effect<{ output: typeof output.Type }, E, R>) =>
  CommandExecutor.use((executor) => executor.run({ config: {}, output, handler }, {}, Layer.empty));

it.effect("delivers a text report and diagnostic before recording drift as a result", () => {
  const out = mockOutput({ format: "text" });
  const process = mockProcessControl();
  const analytics = mockContextualAnalytics();
  return Effect.gen(function* () {
    yield* CommandExecutor.use((executor) =>
      executor.run(
        {
          config: {},
          output,
          handler: () =>
            Effect.succeed({ output: { value: "changed" }, exit: ManagedExit.report(2) }),
          hooks: {
            onResultReady: (result, { ux }) =>
              Effect.gen(function* () {
                yield* ux.writeStdoutLine(result.output.value);
                yield* ux.writeStderr("drift\n", { suppressInMachineMode: true });
                expect(process.exitCode).toBeUndefined();
              }),
          },
        },
        {},
        Layer.empty,
      ),
    );
    expect(out.stdoutText).toBe("changed\n");
    expect(out.stderrText).toBe("drift\n");
    expect(process.exitCode).toBe(2);
    expect(analytics.captured[0]?.properties.exit_code).toBe(2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        runtime.pipe(Layer.provideMerge(collaborators(out))),
        process.layer,
        analytics.layer,
      ),
    ),
  );
});

it.effect("does not classify a directly set process status of 2 as drift", () => {
  const out = mockOutput({ format: "text" });
  const process = mockProcessControl();
  const analytics = mockContextualAnalytics();
  return Effect.gen(function* () {
    yield* run(() =>
      ProcessControl.use((pc) => pc.setExitCode(2)).pipe(Effect.as({ output: { value: "done" } })),
    );
    expect(process.exitCode).toBe(2);
    expect(analytics.captured[0]?.properties.exit_code).toBe(1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        runtime.pipe(Layer.provideMerge(collaborators(out))),
        process.layer,
        analytics.layer,
      ),
    ),
  );
});

it.effect("presents the text result before reporting its typed exit reason", () => {
  const out = mockOutput({ format: "text" });
  const process = mockProcessControl();
  const exitReason = new ReportExit();
  const reported: unknown[] = [];
  return Effect.gen(function* () {
    const error = yield* CommandExecutor.use((executor) =>
      executor.run(
        {
          config: {},
          output,
          handler: () =>
            Effect.succeed({ output: { value: "done" }, exit: ManagedExit.failure(exitReason) }),
          hooks: { onResultReady: (result, { ux }) => ux.writeStdoutLine(result.output.value) },
        },
        {},
        Layer.empty,
      ),
    ).pipe(Effect.flip);
    expect(error).toBe(exitReason);
    expect(reported).toEqual([exitReason]);
    expect(process.exitCode).toBeUndefined();
  }).pipe(
    Effect.provideService(TerminalResponse, {
      reportFailure: (cause) =>
        Effect.sync(() => {
          expect(out.stdoutText).toBe("done\n");
          reported.push(Cause.squash(cause));
        }),
      markAttempt: Effect.void,
      markWriterDefect: Effect.void,
    }),
    Effect.provide(
      Layer.merge(runtime.pipe(Layer.provideMerge(collaborators(out))), process.layer),
    ),
  );
});

const outcomes = [
  { outcome: "normal", status: undefined, requested: undefined },
  { outcome: "findings", status: 1, requested: ManagedExit.failure(new ReportExit()) },
  { outcome: "report", status: 1, requested: ManagedExit.report(1) },
  { outcome: "drift", status: 2, requested: ManagedExit.report(2) },
] as const;
const deliveryCases = (["json", "stream-json"] as const).flatMap((format) =>
  outcomes.flatMap((outcome) =>
    ["ok", "failed", "closed"].map((write) => ({ format, ...outcome, write })),
  ),
);
it.effect.each(deliveryCases)(
  "delivers the machine result before applying exit status ($format: $outcome, write: $write)",
  ({ format, status, requested, write }) => {
    const out = mockOutput({ format });
    const process = mockProcessControl();
    const data = { value: "done" };
    const analytics = mockContextualAnalytics();
    const defect = write === "closed" ? new StdoutClosedError() : new Error("stdout write failed");
    const failedWrite = write !== "ok";
    return Effect.gen(function* () {
      const exit = yield* CommandExecutor.use((executor) =>
        executor.run(
          {
            config: {},
            output,
            handler: () => Effect.succeed({ output: data, exit: requested }),
          },
          {},
          Layer.empty,
        ),
      ).pipe(Effect.exit);
      if (failedWrite) {
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
        expect(out.stdoutText).toBe("");
      } else {
        expect(Exit.isSuccess(exit)).toBe(true);
        if (format === "json") expect(out.stdoutText).toBe('{"value":"done"}\n');
        else expect(out.events).toEqual([{ type: "result", data, timestamp: expect.any(String) }]);
      }
      expect(out.failures).toEqual([]);
      expect(process.exitCode).toBe(failedWrite ? undefined : status);
      expect(analytics.captured[0]?.properties.exit_code).toBe(
        write === "closed" ? 0 : failedWrite ? 1 : (status ?? 0),
      );
    }).pipe(
      Effect.updateService(Output, (writer) => ({
        ...writer,
        result: (data) =>
          Effect.suspend(() => {
            expect(process.exitCode).toBeUndefined();
            return failedWrite ? Effect.die(defect) : writer.result(data);
          }),
      })),
      Effect.provide(
        Layer.mergeAll(
          runtime.pipe(Layer.provideMerge(collaborators(out))),
          process.layer,
          analytics.layer,
        ),
      ),
    );
  },
);

it.effect("writes a stream-json warning after the result without adding it to the payload", () => {
  const stdout: string[] = [];
  const stdio = Stdio.layerTest({
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        }),
      ),
  });
  return Effect.gen(function* () {
    yield* run(() => Effect.succeed({ output: { value: "ready" }, warning: "Check the address" }));
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
    const records = yield* Effect.forEach(stdout.join("").trimEnd().split("\n"), (line) =>
      decode(line),
    );
    expect(records).toEqual([
      { type: "result", data: { value: "ready" }, timestamp: expect.any(String) },
      { type: "log", level: "warn", message: "Check the address", timestamp: expect.any(String) },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        runtime.pipe(Layer.provideMerge(collaborators(mockOutput({ format: "stream-json" })))),
        streamJsonOutputLayer.pipe(Layer.provideMerge(stdio)),
      ),
    ),
  );
});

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
      let stdoutCalls = 0;
      let stdoutLineCalls = 0;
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
            config: {},
            output,
            handler: () =>
              CommandUX.use((ux) =>
                Effect.gen(function* () {
                  yield* ux.writeStderr("Working");
                  let renders = 0;
                  const diagnostic = ux.writeStderr(
                    () => {
                      renders++;
                      return " in text mode";
                    },
                    { suppressInMachineMode: true },
                  );
                  expect(renders).toBe(0);
                  yield* diagnostic;
                  yield* ux.writeStderrLine(() => ".");
                  yield* ux.writeStderrLine(
                    () => {
                      renders++;
                      return "";
                    },
                    { suppressInMachineMode: true },
                  );
                  expect(renders).toBe(format === "text" ? 2 : 0);
                  yield* ux.writeStdout("prefix: ");
                  const write = ux.writeStdout(() => {
                    stdoutCalls++;
                    return "working\n";
                  });
                  expect(stdoutCalls).toBe(0);
                  yield* write;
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
                  const write = ux.writeStdoutLine(() => {
                    stdoutLineCalls++;
                    return `Ready: ${value}\n`;
                  });
                  expect(stdoutLineCalls).toBe(0);
                  yield* write;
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
        const prefix = format === "text" ? "prefix: working\n" : "";
        expect(out.stdoutText).toBe(prefix);
        expect(stdoutCalls).toBe(format === "text" ? 1 : 0);
        expect(stdoutLineCalls).toBe(0);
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
        expect(stdoutCalls).toBe(format === "text" ? 1 : 0);
        expect(stdoutLineCalls).toBe(format === "text" ? 1 : 0);
        expect(out.stdoutText).toBe(
          format === "text"
            ? `${prefix}Ready: result\n\n\n  \n   V      \n  --------\n   result \n\n`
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
