import {
  Cause,
  Context,
  Effect,
  Exit,
  flow,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  type Stdio,
} from "effect";
import { Command, type Param } from "effect/cli";

import { TerminalResponse } from "../shared/cli/terminal-response.service.ts";
import {
  failureBesideClosedStdout,
  ignoreStdoutClosed,
  reportsOnStderr,
} from "../shared/output/errors.ts";
import { withJsonErrorHandling } from "../shared/output/json-error-handling.ts";
import { normalizeCliError } from "../shared/output/normalize-error.ts";
import { Output } from "../shared/output/output.service.ts";
import type { ProcessControl } from "../shared/runtime/process-control.service.ts";
import type { CommandRuntime } from "../shared/runtime/command-runtime.service.ts";
import type { Analytics } from "../shared/telemetry/analytics.service.ts";
import type { InvalidOutputFormatError } from "./output-formats.ts";
import { requireHostedMutationConsent } from "./hosted-consent/hosted-consent.ts";
import type { RemovedSurfaceError } from "./removed-command.ts";
import { withCommandTelemetry } from "../telemetry/command-telemetry.ts";
import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../telemetry/telemetry-state.service.ts";

interface CommandUXShape {
  /** Open a sink for one managed output attempt. Await writes and use the sink only inside the callback. */
  readonly withByteSink: <A, E, R>(
    use: (sink: ByteSink) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, Exclude<R, Scope.Scope>>;
  readonly requireHostedMutationConsent: typeof requireHostedMutationConsent;
  readonly task: <A, E, R>(
    message: string,
    operation: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Writes text unchanged in every format unless suppression is requested. */
  readonly writeStderr: (
    text: string,
    options?: { readonly suppressInMachineMode?: boolean },
  ) => Effect.Effect<void>;
  /** Same suppression policy as writeStderr; appends a newline when emitted. */
  readonly writeStderrLine: CommandUXShape["writeStderr"];
  /** Writes text unchanged in text mode and writes nothing in machine modes. */
  readonly writeStdout: (text: string) => Effect.Effect<void>;
  /** Appends a newline in text mode and writes nothing in machine modes. */
  readonly writeStdoutLine: CommandUXShape["writeStdout"];
  /** Tracks the project for invocation cleanup, including when subsequent work fails. */
  readonly setProjectRef: (ref: string) => Effect.Effect<void>;
}

/** Apply shared UX policy to immediate interaction; these writes do not signal final success. */
export class CommandUX extends Context.Service<CommandUX, CommandUXShape>()("supabase/CommandUX") {}

interface ByteSink {
  /** Await each write before producing the next chunk. */
  readonly write: (chunk: Uint8Array) => Effect.Effect<void>;
}

// CLI v3 writes the original bytes even when a machine output mode is selected.
const v3PassthroughByteStreamAdapter = (deliver: ByteSink["write"]): ByteSink => ({
  write: deliver,
});

interface ResultReadyContext {
  readonly ux: Pick<CommandUXShape, "writeStdoutLine">;
}

/**
 * Hooks let commands react to named events while the executor owns their order.
 * Add a hook when a command needs to act at a distinct point in its lifecycle,
 * for example after result delivery or when the invocation ends.
 */
interface ManagedHooks<A> {
  /**
   * Runs once in every output mode after the handler returns and required cleanup succeeds.
   * Use only data and services that survive cleanup. Failure or interruption skips the hook.
   * The executor waits for the hook to succeed before encoding or writing a machine result.
   */
  readonly onResultReady?: (result: A, context: ResultReadyContext) => Effect.Effect<void>;
}

type ResultSchema = Schema.Codec<unknown, unknown>;
interface ManagedResult<S extends ResultSchema> {
  readonly output: S["Type"];
  readonly hookData?: unknown;
}

type ProjectRef = string | Option.Option<string>;

type Handler<Flags, Project extends ProjectRef, A, E, R, PE, PR> =
  | {
      readonly resolveProject?: never;
      readonly handler: (flags: Flags) => Effect.Effect<A, E, R>;
    }
  | {
      readonly resolveProject: (flags: Flags) => Effect.Effect<Project, PE, PR>;
      readonly handler: (flags: Flags, project: NoInfer<Project>) => Effect.Effect<A, E, R>;
    };

type Declaration<
  Flags,
  Project extends ProjectRef,
  S extends ResultSchema,
  A extends ManagedResult<S>,
  E,
  R,
  PE,
  PR,
> = Handler<Flags, Project, A, E, R, PE, PR> & {
  readonly output: S;
  readonly hooks?: ManagedHooks<NoInfer<A>>;
};

type LegacyDeclaration<Flags, Project extends ProjectRef, E, R, PE, PR> = Handler<
  Flags,
  Project,
  unknown,
  E,
  R,
  PE,
  PR
> & { readonly output?: never; readonly hooks?: never };

type VoidDeclaration<Flags, Project extends ProjectRef, E, R, PE, PR> = Handler<
  Flags,
  Project,
  void,
  E,
  R,
  PE,
  PR
> & {
  readonly output?: never;
  readonly hooks?: never;
};

type ManagedDeclaration<
  Flags,
  Project extends ProjectRef,
  S extends ResultSchema,
  A extends ManagedResult<S>,
  E,
  R,
  PE,
  PR,
> = Declaration<Flags, Project, S, A, E, R, PE, PR> | VoidDeclaration<Flags, Project, E, R, PE, PR>;

const hasOutput = <D extends { readonly output?: ResultSchema }>(
  declaration: D,
): declaration is Extract<D, { readonly output: ResultSchema }> => declaration.output !== undefined;

type ExecutionDeclaration<
  Flags,
  Project extends ProjectRef,
  S extends ResultSchema,
  A extends ManagedResult<S>,
  E,
  R,
  PE,
  PR,
> =
  | (ManagedDeclaration<Flags, Project, S, A, E, R, PE, PR> & { readonly owner: "executor" })
  | (LegacyDeclaration<Flags, Project, E, R, PE, PR> & { readonly owner: "handler" });

type ExecutionServices =
  | Output
  | LinkedProjectCache
  | TelemetryState
  | Analytics
  | CommandRuntime
  | ProcessControl
  | Stdio.Stdio;

interface CommandExecutorShape {
  readonly run: <
    Flags extends Record<string, unknown>,
    Project extends ProjectRef,
    S extends ResultSchema,
    A extends ManagedResult<S>,
    E,
    R,
    LA,
    LE,
    LR,
    PE = never,
    PR = never,
  >(
    declaration: ExecutionDeclaration<Flags, Project, S, A, E, R, PE, PR>,
    flags: Flags,
    required: Layer.Layer<LA, LE, LR>,
    config?: Record<string, Param.Any>,
  ) => Effect.Effect<
    void,
    E | PE | LE | InvalidOutputFormatError | RemovedSurfaceError,
    Exclude<Exclude<Exclude<R | PR, CommandUX>, Scope.Scope>, LA> | LR | ExecutionServices
  >;
}

export class CommandExecutor extends Context.Service<CommandExecutor, CommandExecutorShape>()(
  "supabase/CommandExecutor",
) {}

const isMachine = (output: Output["Service"]) => output.format !== "text";

// TODO(CLI-3186): Share stderr and task primitives with Output. Until then, delegate to
// Output so messages pause the same spinner that legacy commands use.
const commandUX = (
  output: Output["Service"],
  invocation: Pick<CommandUXShape, "setProjectRef" | "withByteSink">,
): CommandUXShape => {
  const writeStdout: CommandUXShape["writeStdout"] = (text) =>
    isMachine(output) ? Effect.void : output.raw(text);
  const writeStderr: CommandUXShape["writeStderr"] = (text, options) =>
    options?.suppressInMachineMode && isMachine(output) ? Effect.void : output.raw(text, "stderr");
  return {
    ...invocation,
    requireHostedMutationConsent,
    task: (message, operation) =>
      isMachine(output)
        ? operation
        : Effect.acquireUseRelease(
            output.task(message),
            () => operation,
            (task, exit) =>
              bestEffort(
                Effect.suspend(() =>
                  Exit.isFailure(exit) &&
                  Cause.hasFails(exit.cause) &&
                  !Cause.hasDies(exit.cause) &&
                  !Cause.hasInterrupts(exit.cause)
                    ? task.fail()
                    : task.clear,
                ),
              ),
          ),
    writeStdout,
    writeStdoutLine: (text) => writeStdout(`${text}\n`),
    writeStderr,
    writeStderrLine: (text, options) => writeStderr(`${text}\n`, options),
  };
};

const bestEffort = (effect: Effect.Effect<void>) => effect.pipe(Effect.ignoreCause);

/** Tracks whether this invocation has written its terminal response, and reports failures once. */
const terminalWriter = Effect.fnUntraced(function* (output: Output["Service"]) {
  const response = yield* TerminalResponse;
  const attempted = yield* Ref.make(false);
  const reportDefect = yield* Ref.make<Cause.Cause<never> | undefined>(undefined);
  const markWriterDefect = (cause: Cause.Cause<never>) => {
    const remaining = failureBesideClosedStdout(cause);
    return remaining !== undefined && Cause.hasDies(remaining) && !Cause.hasInterrupts(cause)
      ? response.markWriterDefect
      : Effect.void;
  };
  const write = (mark: Effect.Effect<void>, deliver: () => Effect.Effect<void>) =>
    Ref.set(attempted, true).pipe(
      Effect.andThen(mark),
      Effect.andThen(Effect.suspend(deliver)),
      Effect.tapCause(markWriterDefect),
    );
  const writeTerminal = (deliver: () => Effect.Effect<void>) =>
    write(response.markAttempt, deliver);
  const reportFailure = (cause: Cause.Cause<unknown>) =>
    Effect.gen(function* () {
      if (yield* Ref.get(attempted)) return;
      if (isMachine(output) && !Cause.hasDies(cause) && !Cause.hasInterrupts(cause)) {
        const typed = Cause.findErrorOption(cause);
        if (Option.isSome(typed)) {
          const error = normalizeCliError(typed.value);
          return yield* reportsOnStderr(typed.value)
            ? writeTerminal(() => output.raw(`${error.message}\n`, "stderr"))
            : ignoreStdoutClosed(writeTerminal(() => output.fail(error)));
        }
      }
      const report = response.reportFailure(cause);
      yield* isMachine(output) ? report.pipe(Effect.tapCause(markWriterDefect)) : report;
    }).pipe(
      Effect.catchCause((writeCause) =>
        Cause.hasInterrupts(writeCause)
          ? Effect.failCause(writeCause)
          : Ref.set(reportDefect, writeCause),
      ),
    );
  return {
    writeTerminal,
    writeStream: (deliver: () => Effect.Effect<void>) => write(response.markStreamAttempt, deliver),
    reportFailure,
    // Telemetry classifies the original failure; the caller still gets the delivery defect.
    failWithDeliveryDefect: <E>(cause: Cause.Cause<E>) =>
      Ref.get(reportDefect).pipe(
        Effect.flatMap((defect) =>
          Effect.failCause(Cause.hasInterruptsOnly(cause) ? cause : (defect ?? cause)),
        ),
      ),
  };
});

type TerminalWriter = Effect.Success<ReturnType<typeof terminalWriter>>;

const byteSink =
  (
    output: Output["Service"],
    terminal: Pick<TerminalWriter, "writeStream">,
    declaration: { readonly managed: boolean; readonly structured: boolean },
  ): CommandUXShape["withByteSink"] =>
  (use) =>
    Effect.gen(function* () {
      if (!declaration.managed) {
        return yield* Effect.die(new Error("Byte sinks require executor-managed output."));
      }
      if (declaration.structured && isMachine(output)) {
        return yield* Effect.die(
          new Error("Cannot write raw bytes to stdout with a structured machine result."),
        );
      }
      let closed = false;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
        }),
      );
      const sink = v3PassthroughByteStreamAdapter((bytes) =>
        Effect.suspend(() => {
          if (closed) return Effect.die(new Error("Cannot write to a closed byte stream."));
          // Opening an empty stream does not reserve stdout from the failure reporter.
          return bytes.byteLength === 0
            ? Effect.void
            : terminal.writeStream(() => output.rawBytes(bytes));
        }),
      );
      return yield* use(sink);
    }).pipe(Effect.scoped);

const run: CommandExecutorShape["run"] = (declaration, flags, required, config) =>
  Effect.gen(function* () {
    const requiredScope = yield* Scope.fork(yield* Scope.Scope);
    // Acquire before instrumentation, as with Command.provide. Do not borrow a memoized scope
    // that could retain a required layer past the delivery boundary.
    const services = yield* Layer.buildWithMemoMap(
      required,
      Layer.makeMemoMapUnsafe(),
      requiredScope,
    );
    const output = yield* Output;
    const cache = yield* LinkedProjectCache;
    const telemetry = yield* TelemetryState;
    let linkedProject: string | undefined;
    let entered = false;
    const terminal = yield* terminalWriter(output);
    const ux = commandUX(output, {
      withByteSink: byteSink(output, terminal, {
        managed: declaration.owner === "executor",
        structured: hasOutput(declaration),
      }),
      setProjectRef: (ref) =>
        Effect.sync(() => {
          linkedProject = ref;
        }),
    });
    const finalize = Effect.suspend(() => {
      if (!entered) return Effect.void;
      const ref = linkedProject;
      const cacheProject = ref === undefined ? Effect.void : Effect.suspend(() => cache.cache(ref));
      const flush = Effect.suspend(() => telemetry.flush);
      return bestEffort(cacheProject).pipe(Effect.ensuring(bestEffort(flush)));
    });
    const start = <A, E, R>(
      handler: () => Effect.Effect<A, E, R>,
      project: Option.Option<string>,
    ) =>
      Effect.suspend(() => {
        // Arm cleanup at handler entry, not while resolution is still interruptible.
        entered = true;
        linkedProject = Option.getOrUndefined(project);
        return handler();
      });
    const inInvocation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(CommandUX, ux),
        Effect.scoped,
        Effect.provideContext(services),
      );
    const execute = <Project extends ProjectRef, A, E, R, PE, PR>(
      declaration: Handler<typeof flags, Project, A, E, R, PE, PR>,
    ) =>
      Effect.gen(function* () {
        if (!declaration.resolveProject) {
          return yield* start(() => declaration.handler(flags), Option.none());
        }
        const project = yield* declaration.resolveProject(flags);
        return yield* start(
          () => declaration.handler(flags, project),
          typeof project === "string" ? Option.some(project) : project,
        );
      }).pipe(inInvocation);
    const instrument = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      operation.pipe(Effect.ensuring(finalize), withCommandTelemetry({ flags, config }));

    if (declaration.owner === "handler") {
      // Legacy writes do not mark a terminal attempt: the runner owns unhandled failures.
      return yield* instrument(execute(declaration)).pipe(
        withJsonErrorHandling,
        Scope.use(requiredScope),
        Effect.asVoid,
      );
    }

    // Instrumentation can reject flags before the effect that owns required release runs.
    const closeRequiredIfNotEntered = (exit: Exit.Exit<unknown, unknown>) =>
      entered ? Effect.void : Scope.close(requiredScope, exit);

    const deliver = <E, R>(operation: Effect.Effect<void, E, R>) =>
      operation.pipe(
        Effect.tapCause(terminal.reportFailure),
        instrument,
        Effect.onExit((exit) => closeRequiredIfNotEntered(exit)),
        Effect.catchCause(terminal.failWithDeliveryDefect),
      );

    if (!hasOutput(declaration)) {
      return yield* execute(declaration).pipe(
        Effect.onExit((exit) => Scope.close(requiredScope, exit)),
        Effect.asVoid,
        deliver,
      );
    }

    return yield* Effect.gen(function* () {
      // Keep handler finalizers inside the services' lifetime, and own release before delivery.
      const result = yield* execute(declaration).pipe(Scope.use(requiredScope));
      const onResultReady = declaration.hooks?.onResultReady;
      if (onResultReady) {
        yield* onResultReady(result, {
          ux: { writeStdoutLine: ux.writeStdoutLine },
        });
      }
      if (isMachine(output)) {
        const encoded = yield* Schema.encodeEffect(declaration.output)(result.output).pipe(
          Effect.orDie,
        );
        yield* terminal.writeTerminal(() => output.result(encoded));
      }
    }).pipe(deliver);
  }).pipe(Effect.scoped);

export const commandExecutorLayer = Layer.succeed(CommandExecutor, { run });

interface ExecutionRuntime<LA, LE, LR, CA, CE, CR> {
  readonly required: Layer.Layer<LA, LE, LR>;
  readonly completion: Layer.Layer<CA, CE, CR>;
}

export const withManagedHandler = <
  Flags extends Record<string, unknown>,
  Project extends ProjectRef,
  S extends ResultSchema,
  A extends ManagedResult<S>,
  E,
  R,
  LA,
  LE,
  LR,
  CA,
  CE,
  CR,
  PE = never,
  PR = never,
>(
  declaration: ManagedDeclaration<Flags, Project, S, A, E, R, PE, PR> & {
    readonly runtime: ExecutionRuntime<LA, LE, LR, CA, CE, CR>;
    readonly config?: Record<string, Param.Any>;
  },
) =>
  flow(
    Command.withHandler((flags: Flags) =>
      CommandExecutor.use((executor) =>
        executor.run<Flags, Project, S, A, E, R, LA, LE, LR, PE, PR>(
          { ...declaration, owner: "executor" },
          flags,
          declaration.runtime.required,
          declaration.config,
        ),
      ),
    ),
    Command.provide(declaration.runtime.completion),
  );

/** Run a handler that owns its output without delivering an executor result. */
export const withLegacyOutputHandler = <
  Flags extends Record<string, unknown>,
  Project extends ProjectRef,
  E,
  R,
  LA,
  LE,
  LR,
  CA,
  CE,
  CR,
  PE = never,
  PR = never,
>(
  declaration: LegacyDeclaration<Flags, Project, E, R, PE, PR> & {
    readonly runtime: ExecutionRuntime<LA, LE, LR, CA, CE, CR>;
  },
) =>
  flow(
    Command.withHandler((flags: Flags) =>
      CommandExecutor.use((executor) =>
        executor.run({ ...declaration, owner: "handler" }, flags, declaration.runtime.required),
      ),
    ),
    Command.provide(declaration.runtime.completion),
  );
