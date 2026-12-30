import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Fiber,
  flow,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  type Stdio,
} from "effect";
import { Command, type Param } from "effect/cli";
import { GLOBAL_OUTPUT_FORMATS, OutputFlag } from "./global-flags.ts";
import type { OutputFormat } from "../shared/output/types.ts";

import { renderGlamourTable } from "../output/glamour-table.ts";
import { TerminalResponse } from "../shared/cli/terminal-response.service.ts";
import { failureBesideClosedStdout, ignoreStdoutClosed } from "../shared/output/errors.ts";
import { normalizeCliError } from "../shared/output/normalize-error.ts";
import { Output } from "../shared/output/output.service.ts";
import { ProcessControl } from "../shared/runtime/process-control.service.ts";
import type { CommandRuntime } from "../shared/runtime/command-runtime.service.ts";
import type { Analytics } from "../shared/telemetry/analytics.service.ts";
import {
  rejectUnsupportedOutputFlag,
  type UnsupportedOutputFlagError,
} from "./output-flag-policy.ts";
import { agentDetected } from "./agent-mode.ts";
import { emitAgentSignupHint, isMissingLoginError } from "./agent-signup-hint.ts";
import type { InvalidOutputFormatError } from "./output-formats.ts";
import { requireHostedMutationConsent } from "./hosted-consent/hosted-consent.ts";
import type { RemovedSurfaceError } from "./removed-command.ts";
import {
  recordFailureBeforeHandler,
  withCommandTelemetry,
} from "../telemetry/command-telemetry.ts";
import { CommandProject } from "./command-project.service.ts";
import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../telemetry/telemetry-state.service.ts";

export interface TableData {
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

type OutputText = string | (() => string);

interface CommandUXShape {
  /** Builds and writes a table only in text mode. */
  readonly table: (build: () => TableData) => Effect.Effect<void>;
  readonly requireHostedMutationConsent: typeof requireHostedMutationConsent;
  readonly task: <A, E, R>(
    message: string,
    operation: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Writes in every format unless suppressed. Suppressed callbacks never run. */
  readonly writeStderr: (
    text: OutputText,
    options?: { readonly suppressInMachineMode?: boolean },
  ) => Effect.Effect<void>;
  /** Same suppression policy as writeStderr; appends a newline when emitted. */
  readonly writeStderrLine: CommandUXShape["writeStderr"];
  /** Writes text unchanged. A callback runs only when this effect runs in text mode. */
  readonly writeStdout: (text: OutputText) => Effect.Effect<void>;
  /** Same text-only policy as writeStdout; always appends one newline when emitted. */
  readonly writeStdoutLine: CommandUXShape["writeStdout"];
}

export class CommandUX extends Context.Service<CommandUX, CommandUXShape>()("supabase/CommandUX") {}

/** In machine modes, hooks can write diagnostics to stderr; stdout is reserved for the result. */
export interface ResultReadyContext {
  /** Preserve the interactive success marker without emitting a machine result. */
  readonly success: (message: string) => Effect.Effect<void>;
  readonly ux: Pick<
    CommandUXShape,
    "writeStdout" | "writeStdoutLine" | "writeStderr" | "writeStderrLine" | "table"
  >;
}

/**
 * Hooks let commands react to named events while the executor owns their order.
 * Add a hook when a command needs to act at a distinct point in its lifecycle,
 * for example after result delivery or when the invocation ends.
 */
interface ManagedHooks<Flags, A, E, HR> {
  /** Only ambient and completion services are available before required acquisition. */
  readonly onFlagsParsed?: (flags: Flags) => Effect.Effect<void, E | RemovedSurfaceError, HR>;
  /**
   * Runs once in every output mode after the handler returns and required cleanup succeeds.
   * Failure or interruption before that point skips the hook.
   * The executor waits for the hook to succeed before encoding or writing a machine result.
   */
  readonly onResultReady?: (result: A, context: ResultReadyContext) => Effect.Effect<void>;
  /**
   * v3 compatibility only: returns the exact stdout a shipped command wrote where standard
   * delivery would change the bytes, or undefined for standard delivery. Runs after
   * onResultReady; the executor does the write. Removed in v4.
   * New commands use standard delivery.
   *
   * @deprecated Only for commands that shipped in v3. `tools/repo-policy.ts` lists the callers.
   */
  readonly onV3ResultEncode?: (result: A, context: V3ResultEncodeContext) => string | undefined;
}

export interface V3ResultEncodeContext {
  /** The command's Output.format. With -o yaml --output-format stream-json, the quiet
   * text layer supplies "text", so check outputFlag before branching on format. */
  readonly format: OutputFormat;
  /** The -o/--output value, when the invocation passed one. */
  readonly outputFlag: (typeof GLOBAL_OUTPUT_FORMATS)[number] | undefined;
}

/**
 * The executor applies the exit status after delivery. Reports with `preserveExitCodeOnClosedStdout`
 * keep their status if the stdout reader closes while the executor writes the machine result.
 * Report 1 counts as a process-controlled failure, 2 as drift.
 * Failure raises the reason in text mode and sets status 1 without another machine record.
 */
export type ManagedExit<Reason> =
  | {
      readonly _tag: "Report";
      readonly code: 1 | 2;
      readonly preserveExitCodeOnClosedStdout?: boolean;
    }
  | { readonly _tag: "Failure"; readonly reason: Reason };

export const ManagedExit = {
  report: (
    code: 1 | 2,
    options?: { readonly preserveExitCodeOnClosedStdout: boolean },
  ): ManagedExit<never> => ({ _tag: "Report", code, ...options }),
  failure: <Reason>(reason: Reason): ManagedExit<Reason> => ({ _tag: "Failure", reason }),
};

type ResultSchema = Schema.Codec<unknown, unknown>;
interface ManagedResult<S extends ResultSchema, Reason = unknown> {
  readonly output: S["Type"];
  readonly hookData?: unknown;
  /** Emit after the result so stream-json readers see the result event first. */
  readonly warning?: string | undefined;
  readonly exit?: ManagedExit<Reason> | undefined;
}

type ProjectRef = string | Option.Option<string> | { readonly projectRef: string };

const projectRefOf = (project: ProjectRef): Option.Option<string> =>
  typeof project === "string"
    ? Option.some(project)
    : Option.isOption(project)
      ? project
      : Option.some(project.projectRef);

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
  Reason,
  HR,
> = Handler<Flags, Project, A & ManagedResult<S, Reason>, E, R, PE, PR> & {
  readonly output: S;
  readonly config: Readonly<Record<string, Param.Any>>;
  readonly hooks?: ManagedHooks<Flags, NoInfer<A>, E, HR>;
};

type ProjectTrackingServices<Resolve> = Resolve extends undefined ? never : LinkedProjectCache;

type ExecutionServices =
  | Output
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
    Resolve = undefined,
    Reason = never,
    HR = never,
  >(
    declaration: Declaration<Flags, Project, S, A, E, R, PE, PR, Reason, HR> & {
      readonly resolveProject?: Resolve;
    },
    flags: Flags,
    required: Layer.Layer<LA, LE, LR>,
  ) => Effect.Effect<
    void,
    | E
    | Reason
    | PE
    | LE
    | UnsupportedOutputFlagError
    | InvalidOutputFormatError
    | RemovedSurfaceError,
    | Exclude<Exclude<Exclude<R | PR, CommandUX>, Scope.Scope>, LA>
    | LR
    | HR
    | ExecutionServices
    | ProjectTrackingServices<Resolve>
  >;
}

export class CommandExecutor extends Context.Service<CommandExecutor, CommandExecutorShape>()(
  "supabase/CommandExecutor",
) {}

const isMachine = (output: Output["Service"]) => output.format !== "text";

const hintMissingLogin = Effect.fnUntraced(function* (error: unknown) {
  if (isMissingLoginError(error) && (yield* agentDetected)) {
    yield* emitAgentSignupHint({ error });
  }
});

// TODO(CLI-3186): Share stderr and task primitives with Output. Until then, delegate to
// Output so messages pause the same spinner that legacy commands use.
const commandUX = (output: Output["Service"]): CommandUXShape => {
  const writeText = (
    text: OutputText,
    suffix: string,
    stream: "stdout" | "stderr",
    suppress: boolean,
  ) =>
    suppress && isMachine(output)
      ? Effect.void
      : Effect.suspend(() =>
          output.raw((typeof text === "string" ? text : text()) + suffix, stream),
        );
  return {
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
    table: (build) =>
      isMachine(output)
        ? Effect.void
        : Effect.suspend(() => {
            const { headers, rows } = build();
            return output.raw(renderGlamourTable(headers, rows));
          }),
    writeStdout: (text) => writeText(text, "", "stdout", true),
    writeStdoutLine: (text) => writeText(text, "\n", "stdout", true),
    writeStderr: (text, options) =>
      writeText(text, "", "stderr", options?.suppressInMachineMode ?? false),
    writeStderrLine: (text, options) =>
      writeText(text, "\n", "stderr", options?.suppressInMachineMode ?? false),
  };
};

const bestEffort = <R>(effect: Effect.Effect<void, never, R>) => effect.pipe(Effect.ignoreCause);

const flushTelemetry = bestEffort(TelemetryState.use((state) => state.flush));

const run: CommandExecutorShape["run"] = (declaration, flags, required) =>
  Effect.gen(function* () {
    const requiredScope = yield* Scope.fork(yield* Scope.Scope);
    const appliedReportCode = yield* Ref.make<1 | 2 | undefined>(undefined);
    const telemetry = {
      flags,
      config: declaration.config,
      resultExitCode: Ref.get(appliedReportCode),
      failureAtMillis: undefined as number | undefined,
    };
    let awaitFailureWrite = Effect.void;
    // Acquire before instrumentation, as with Command.provide. Do not borrow a memoized scope
    // that could retain a required layer past the delivery boundary.
    const onFlagsParsed = declaration.hooks?.onFlagsParsed;
    const parsed =
      onFlagsParsed && (yield* Effect.exit(Effect.suspend(() => onFlagsParsed(flags))));
    // Replay a hook rejection inside normal delivery. Acquisition failures stay outside it.
    const services =
      parsed && Exit.isFailure(parsed)
        ? Effect.failCause(parsed.cause)
        : Effect.succeed(
            yield* Layer.buildWithMemoMap(required, Layer.makeMemoMapUnsafe(), requiredScope).pipe(
              Effect.tapCause((cause) => recordFailureBeforeHandler(cause, telemetry)),
              // Use the command's output layer for the hint before the root reports the error.
              Effect.tapError(hintMissingLogin),
            ),
          );
    const output = yield* Output;
    // The conditional requirement applies only to declarations with a resolver. Keep the
    // cache outside the required scope, since completion runs after that scope closes.
    const cache = declaration.resolveProject
      ? Option.getOrUndefined(yield* Effect.serviceOption(LinkedProjectCache))
      : undefined;
    const ux = commandUX(output);
    let finalize: Effect.Effect<void> = Effect.void;
    let beforeFailure: Effect.Effect<void> = Effect.void;
    const cacheProject = (cache: LinkedProjectCache["Service"], ref: string) =>
      bestEffort(Effect.suspend(() => cache.cache(ref)));
    const start = <A, E, R>(
      handler: () => Effect.Effect<A, E, R>,
      declared?: { readonly ref: string; readonly cache: LinkedProjectCache["Service"] },
    ) =>
      Effect.gen(function* () {
        const tracking = declared ? Option.none() : yield* Effect.serviceOption(CommandProject);
        const cacheRegisteredProject = Option.match(tracking, {
          onNone: () => Effect.void,
          onSome: (project) => Effect.uninterruptible(bestEffort(project.drain)),
        });
        beforeFailure = cacheRegisteredProject;
        finalize = declared ? cacheProject(declared.cache, declared.ref) : cacheRegisteredProject;
        return yield* handler();
      });
    const execute = <Project extends ProjectRef, A, E, R, PE, PR>(
      declaration: Handler<typeof flags, Project, A, E, R, PE, PR>,
    ) =>
      Effect.gen(function* () {
        yield* rejectUnsupportedOutputFlag;
        if (!declaration.resolveProject) {
          return yield* start(() => declaration.handler(flags));
        }
        if (!cache) return yield* Effect.die("LinkedProjectCache missing for project command");
        const project = yield* declaration.resolveProject(flags);
        const ref = projectRefOf(project);
        return yield* start(
          () => declaration.handler(flags, project),
          Option.isSome(ref) ? { ref: ref.value, cache } : undefined,
        );
      }).pipe(Effect.provideService(CommandUX, ux), Effect.scoped, (operation) =>
        Effect.flatMap(services, (context) => Effect.provideContext(operation, context)),
      );
    const instrument = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      operation.pipe(
        Effect.ensuring(Effect.suspend(() => finalize)),
        withCommandTelemetry(telemetry),
      );

    const response = yield* TerminalResponse;
    const attempted = yield* Ref.make(false);
    const reportDefect = yield* Ref.make<Cause.Cause<never> | undefined>(undefined);
    const markWriterDefect = (cause: Cause.Cause<never>) => {
      const remaining = failureBesideClosedStdout(cause);
      return remaining !== undefined && Cause.hasDies(remaining) && !Cause.hasInterrupts(cause)
        ? response.markWriterDefect
        : Effect.void;
    };
    const writeTerminal = (write: () => Effect.Effect<void>) =>
      Ref.set(attempted, true).pipe(
        Effect.andThen(response.markAttempt),
        Effect.andThen(Effect.suspend(write)),
        Effect.tapCause(markWriterDefect),
      );

    return yield* Effect.gen(function* () {
      // Keep handler finalizers inside the services' lifetime, and own release before delivery.
      const result = yield* execute(declaration).pipe(Scope.use(requiredScope));
      const onResultReady = declaration.hooks?.onResultReady;
      if (onResultReady) {
        yield* onResultReady(result, {
          success: (message) => (isMachine(output) ? Effect.void : output.success(message)),
          ux: {
            writeStdout: ux.writeStdout,
            table: ux.table,
            writeStdoutLine: ux.writeStdoutLine,
            writeStderr: ux.writeStderr,
            writeStderrLine: ux.writeStderrLine,
          },
        });
      }
      const outputFlag = yield* Effect.serviceOption(OutputFlag);
      const raw = declaration.hooks?.onV3ResultEncode?.(result, {
        format: output.format,
        outputFlag: Option.getOrUndefined(Option.flatten(outputFlag)),
      });
      if (raw !== undefined) {
        yield* writeTerminal(() => output.raw(raw));
      } else if (isMachine(output)) {
        const encoded = yield* Schema.encodeEffect(declaration.output)(result.output).pipe(
          Effect.orDie,
        );
        // An optional result can represent a successful operation with no machine record.
        if (encoded !== undefined) {
          const delivery = writeTerminal(() => output.result(encoded));
          // Only opt-in reports retain their status when the reader closes the pipe.
          yield* result.exit?._tag === "Report" && result.exit.preserveExitCodeOnClosedStdout
            ? ignoreStdoutClosed(delivery)
            : delivery;
        }
      }
      if (result.warning !== undefined) yield* output.warn(result.warning);
      const { exit } = result;
      if (!exit) return;
      switch (exit._tag) {
        case "Report":
          yield* (yield* ProcessControl).setExitCode(exit.code);
          return yield* Ref.set(appliedReportCode, exit.code);
        case "Failure":
          if (!isMachine(output)) return yield* Effect.fail(exit.reason);
          return yield* (yield* ProcessControl).setExitCode(1);
        default:
          return yield* Effect.die(exit satisfies never);
      }
    }).pipe(
      Effect.tapCause((cause) =>
        Effect.gen(function* () {
          if (yield* Ref.get(attempted)) return;
          // In-handler registrations preserve legacy cache diagnostics before failure output.
          yield* beforeFailure;
          if (isMachine(output) && !Cause.hasDies(cause) && !Cause.hasInterrupts(cause)) {
            const typed = Cause.findErrorOption(cause);
            if (Option.isSome(typed)) {
              const error = typed.value;
              telemetry.failureAtMillis = yield* Clock.currentTimeMillis;
              yield* hintMissingLogin(error);
              // Start the diagnostic before optional work, but don't let a full pipe block capture.
              const writer = yield* ignoreStdoutClosed(
                writeTerminal(() => output.fail(normalizeCliError(error))),
              ).pipe(Effect.forkScoped({ startImmediately: true }));
              awaitFailureWrite = Fiber.join(writer);
              return;
            }
          }
          const report = response.reportFailure(cause);
          yield* isMachine(output) ? report.pipe(Effect.tapCause(markWriterDefect)) : report;
        }).pipe(
          Effect.catchCauseIf(
            (writeCause) => !Cause.hasInterrupts(writeCause),
            (writeCause) => Ref.set(reportDefect, writeCause),
          ),
        ),
      ),
      instrument,
      // Telemetry classifies the original failure; the caller still gets the delivery defect.
      Effect.catchCause((cause) =>
        awaitFailureWrite.pipe(
          Effect.andThen(Ref.get(reportDefect)),
          Effect.flatMap((defect) =>
            Effect.failCause(Cause.hasInterruptsOnly(cause) ? cause : (defect ?? cause)),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.ensuring(flushTelemetry));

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
  Resolve = undefined,
  Reason = never,
  HR = never,
>(
  declaration: Declaration<Flags, Project, S, A, E, R, PE, PR, Reason, HR> & {
    readonly resolveProject?: Resolve;
    readonly runtime: ExecutionRuntime<LA, LE, LR, CA, CE, CR>;
  },
) =>
  flow(
    Command.withHandler((flags: Flags) =>
      CommandExecutor.use((executor) =>
        executor.run<Flags, Project, S, A, E, R, LA, LE, LR, PE, PR, Resolve, Reason, HR>(
          declaration,
          flags,
          declaration.runtime.required,
        ),
      ),
    ),
    Command.provide(declaration.runtime.completion),
  );
