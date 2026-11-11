import {
  autocomplete,
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  multiselect,
  outro,
  password,
  progress as clackProgress,
  select,
  spinner,
  text,
} from "@clack/prompts";
import { Writable } from "node:stream";
import { styleText } from "node:util";
import {
  Effect,
  Fiber,
  Layer,
  PlatformError,
  References,
  Schema,
  Stdio,
  Stream,
} from "effect";

import { envValue } from "../config/env-option.ts";
import { Tty } from "../runtime/tty.service.ts";
import { CONTEXT_CANCELED_MESSAGE, StdoutClosedError } from "./errors.ts";
import { type PlanGateEntitlement, upgradeHint } from "./normalize-error.ts";
import { Output } from "./output.service.ts";
import type { StreamEvent } from "./types.ts";

const TASK_SPINNER_DELAY_MS = 200;

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) =>
  encodeJsonString(value).pipe(
    Effect.mapError((error) => new TypeError(error.message, { cause: error })),
    Effect.orDie,
  );

function formatTaskMessage(message: string | undefined): string | undefined {
  if (message === undefined || !message.includes("\n")) {
    return message;
  }

  const guide = `${styleText("gray", "│")}  `;
  const [firstLine, ...rest] = message.split("\n");
  return [firstLine, ...rest.map((line) => `${guide}${line}`)].join("\n");
}

// libuv reports a write to a pipe whose reader exited as `EOF` on Windows (`ERROR_BROKEN_PIPE`).
const brokenPipeCodes: ReadonlySet<unknown> = new Set(["EPIPE", "EOF"]);

const isBrokenPipe = (error: PlatformError.PlatformError): boolean => {
  const cause = error.reason.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    brokenPipeCodes.has(cause.code)
  );
};

/* A direct write (clack's progress lines, `--debug`) can meet the closed pipe first and leave the
   process stream errored, and the sink would then wait forever for `drain`. Bun sets `errored` a
   tick after that write, so nothing may yield between this check and the sink's `error` listener. */
const writeStdio = (
  stdio: typeof Stdio.Stdio.Service,
  stream: "stdout" | "stderr",
  chunk: string | Uint8Array,
) =>
  Effect.suspend(() => {
    const errored = process[stream].errored;
    if (errored !== null) {
      return Effect.fail(
        PlatformError.systemError({
          module: "Stdio",
          method: stream,
          _tag: "Unknown",
          cause: errored,
        }),
      );
    }
    return Stream.make(chunk).pipe(
      Stream.run(stream === "stderr" ? stdio.stderr() : stdio.stdout()),
    );
  }).pipe(Effect.provideService(References.PreventSchedulerYield, true));

/* Keyed by the Stdio service so output layers sharing one skip a stream any of them saw close.
   Layers on another Stdio (run.ts builds the final-error layer on its own) see it via `errored`. */
const closedStreams = new WeakMap<typeof Stdio.Stdio.Service, Set<"stdout" | "stderr">>();

/**
 * Shared by all three layers. The sink waits for `drain`; `process.stdout.write`
 * does not, so a streamed payload piped to a slow consumer buffers in memory.
 *
 * A closed stream never emits `drain` or `error` again, so writes to it are skipped rather than
 * left to hang. A closed stdout also ends the command with `StdoutClosedError`; a closed stderr
 * only drops diagnostics.
 */
const stdioWriter = (stdio: typeof Stdio.Stdio.Service) => {
  const closed = closedStreams.get(stdio) ?? new Set();
  closedStreams.set(stdio, closed);
  return (chunk: string | Uint8Array, stream: "stdout" | "stderr" = "stdout") =>
    Effect.suspend(() =>
      closed.has(stream)
        ? Effect.void
        : writeStdio(stdio, stream, chunk).pipe(
            Effect.catchIf(isBrokenPipe, () =>
              Effect.sync(() => closed.add(stream)).pipe(
                Effect.andThen(
                  stream === "stdout" ? Effect.die(new StdoutClosedError()) : Effect.void,
                ),
              ),
            ),
            Effect.orDie,
          ),
    );
};

/**
 * Text output in the current look: the established layout, used everywhere except a terminal with
 * the next look on. Removed in v4, when the next look becomes the only one.
 */
export const currentTextOutputLayer = Layer.effect(
  Output,
  Effect.gen(function* () {
    const tty = yield* Tty;
    const write = stdioWriter(yield* Stdio.Stdio);
    const scope = yield* Effect.scope;

    const DEFAULT_AUTOCOMPLETE_THRESHOLD = 10;
    const buildSelectOptions = (
      options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly hint?: string;
      }>,
    ): Parameters<typeof select<string>>[0]["options"] =>
      options.map((option) => {
        const clackOption: Parameters<typeof select<string>>[0]["options"][number] = {
          value: option.value,
          label: option.label,
        };
        if (option.hint !== undefined) {
          clackOption.hint = option.hint;
        }
        return clackOption;
      });
    const buildAutocompleteOptions = (
      options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly hint?: string;
      }>,
    ) =>
      options.map((option) => {
        const clackOption: {
          value: string;
          label: string;
          hint?: string;
        } = {
          value: option.value,
          label: option.label,
        };
        if (option.hint !== undefined) {
          clackOption.hint = option.hint;
        }
        return clackOption;
      });

    const buildMultiSelectOptions = (
      options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly hint?: string;
      }>,
    ): Parameters<typeof multiselect<string>>[0]["options"] =>
      options.map((option) => {
        const clackOption: Parameters<typeof multiselect<string>>[0]["options"][number] = {
          value: option.value,
          label: option.label,
        };
        if (option.hint !== undefined) {
          clackOption.hint = option.hint;
        }
        return clackOption;
      });
    const promptSelect = (
      message: string,
      options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly hint?: string;
      }>,
      behavior: {
        readonly mode?: "auto" | "select" | "autocomplete";
        readonly autocompleteThreshold?: number;
        readonly placeholder?: string;
        readonly maxItems?: number;
        readonly stream?: "stdout" | "stderr";
        readonly silentCancel?: boolean;
      } = {},
    ) =>
      Effect.gen(function* () {
        const mode = behavior.mode ?? "auto";
        const effectiveMode =
          mode === "auto"
            ? options.length > (behavior.autocompleteThreshold ?? DEFAULT_AUTOCOMPLETE_THRESHOLD)
              ? "autocomplete"
              : "select"
            : mode;
        // clack defaults these to `process.stdout`; only override when a
        // caller explicitly asks for stderr.
        const clackOutput = behavior.stream === "stderr" ? process.stderr : undefined;
        const value = yield* Effect.promise(() =>
          effectiveMode === "autocomplete"
            ? autocomplete<string>({
                message,
                options: buildAutocompleteOptions(options),
                ...(behavior.placeholder !== undefined
                  ? { placeholder: behavior.placeholder }
                  : {}),
                ...(behavior.maxItems !== undefined ? { maxItems: behavior.maxItems } : {}),
                ...(clackOutput !== undefined ? { output: clackOutput } : {}),
              })
            : select<string>({
                message,
                options: buildSelectOptions(options),
                ...(behavior.maxItems !== undefined ? { maxItems: behavior.maxItems } : {}),
                ...(clackOutput !== undefined ? { output: clackOutput } : {}),
              }),
        );
        if (isCancel(value)) {
          if (behavior.silentCancel !== true) {
            cancel(
              "Operation cancelled.",
              clackOutput !== undefined ? { output: clackOutput } : undefined,
            );
          }
          return yield* Effect.interrupt;
        }
        return value;
      });

    const promptMultiSelect = (
      message: string,
      options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly hint?: string;
      }>,
    ) =>
      Effect.gen(function* () {
        const value = yield* Effect.promise(() =>
          multiselect<string>({
            message,
            options: buildMultiSelectOptions(options),
          }),
        );
        if (isCancel(value)) {
          cancel("Operation cancelled.");
          return yield* Effect.interrupt;
        }
        return value;
      });

    // Writes pause the shown task spinner so they never share its row; the task's final
    // line waits for the last in-flight write.
    interface ShownSpinner {
      handle: ReturnType<typeof spinner>;
      message: string;
      pauses: number;
      settle?: () => void;
    }
    let activeSpinner: ShownSpinner | undefined;

    const pauseSpinner = (): ShownSpinner | undefined => {
      if (activeSpinner === undefined) return undefined;
      if (activeSpinner.pauses === 0) activeSpinner.handle.clear();
      activeSpinner.pauses += 1;
      return activeSpinner;
    };

    // Without the guide, a resume adds no extra `│` line.
    const resumeSpinner = (paused: ShownSpinner | undefined) => {
      if (paused === undefined || paused.pauses === 0) return;
      paused.pauses -= 1;
      if (paused.pauses > 0) return;
      paused.handle = spinner({ withGuide: false });
      paused.handle.start(formatTaskMessage(paused.message));
      paused.settle?.();
    };

    // A spinner due to appear during an unpaused write waits until such writes finish.
    let unpausedWrites = 0;
    let showWhenIdle: (() => void) | undefined;

    const withSpinnerPaused = <A, E, R>(
      makeEffect: (spinnerPaused: boolean) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const paused = pauseSpinner();
        if (paused !== undefined)
          return makeEffect(true).pipe(Effect.ensuring(Effect.sync(() => resumeSpinner(paused))));
        unpausedWrites += 1;
        return makeEffect(false).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              unpausedWrites -= 1;
              if (unpausedWrites > 0 || showWhenIdle === undefined) return;
              const show = showWhenIdle;
              showWhenIdle = undefined;
              show();
            }),
          ),
        );
      });

    // clack writes to `process.stdout` itself; rendering into a buffer sends the line through
    // `write`, which handles a closed stdout.
    const logAround = (
      emit: (message: string, opts: { spacing?: number; output: Writable }) => void,
      message: string,
    ) =>
      withSpinnerPaused((spinnerPaused) => {
        let rendered = "";
        const output = new Writable({
          write(chunk, _encoding, done) {
            rendered += String(chunk);
            done();
          },
        });
        emit(message, spinnerPaused ? { spacing: 0, output } : { output });
        return write(rendered);
      });

    return Output.of({
      format: "text" as const,
      interactive: tty.stdoutIsTty,
      intro: (title: string) => Effect.sync(() => intro(title)),
      outro: (message: string) => Effect.sync(() => outro(message)),
      info: (message: string) => logAround(log.info, message),
      warn: (message: string) => logAround(log.warn, message),
      error: (message: string) => logAround(log.error, message),
      event: (event: StreamEvent) =>
        (event.type === "log-entry"
          ? Effect.succeed(`[${event.service}] ${event.line}`)
          : encodeJson(event)
        ).pipe(Effect.flatMap((message) => logAround(log.info, message))),
      task: (message: string) =>
        Effect.gen(function* () {
          let shown = false;
          let settled = false;
          let currentMessage = message;
          let shownSpinner: ShownSpinner | undefined;

          // clack's spinner writes cursor/animation escape codes, so non-TTY stdout
          // gets plain progress lines instead.
          let lastLogged: string | undefined;
          const show = () => {
            if (settled) {
              return;
            }
            if (!tty.stdoutIsTty) {
              lastLogged = currentMessage;
              log.step(currentMessage);
              return;
            }
            shownSpinner = { handle: spinner(), message: currentMessage, pauses: 0 };
            shown = true;
            shownSpinner.handle.start(currentMessage);
            activeSpinner = shownSpinner;
          };

          const pendingStart = yield* Effect.sync(() => {
            if (unpausedWrites > 0) showWhenIdle = show;
            else show();
          }).pipe(
            Effect.delay(TASK_SPINNER_DELAY_MS),
            Effect.forkIn(scope, { startImmediately: true }),
          );

          const finish = (render: () => void) =>
            Effect.sync(() => {
              settled = true;
              const settle = () => {
                render();
                if (activeSpinner === shownSpinner) activeSpinner = undefined;
              };
              if (shownSpinner !== undefined && shownSpinner.pauses > 0)
                shownSpinner.settle = settle;
              else settle();
            }).pipe(Effect.andThen(Fiber.interrupt(pendingStart)));

          return {
            message: (nextMessage: string) =>
              Effect.sync(() => {
                if (settled) {
                  return;
                }
                currentMessage = nextMessage;
                if (shownSpinner !== undefined) {
                  shownSpinner.message = nextMessage;
                  if (shownSpinner.pauses === 0)
                    shownSpinner.handle.message(formatTaskMessage(nextMessage));
                } else if (lastLogged !== undefined && lastLogged !== nextMessage) {
                  // Polling tasks repeat the same message; log only changes.
                  lastLogged = nextMessage;
                  log.step(nextMessage);
                }
              }),
            succeed: (nextMessage?: string) =>
              finish(() => {
                if (shown) {
                  shownSpinner?.handle.stop(formatTaskMessage(nextMessage));
                  return;
                }
                if (nextMessage !== undefined) {
                  log.success(nextMessage);
                }
              }),
            fail: (nextMessage?: string) =>
              finish(() => {
                if (shown) {
                  shownSpinner?.handle.error(formatTaskMessage(nextMessage));
                  return;
                }
                if (nextMessage !== undefined) {
                  log.error(nextMessage);
                }
              }),
            info: (nextMessage?: string) =>
              finish(() => {
                if (shown) {
                  shownSpinner?.handle.clear();
                }
                if (nextMessage !== undefined) {
                  log.info(nextMessage);
                }
              }),
            cancel: (nextMessage?: string) =>
              finish(() => {
                if (shown) {
                  shownSpinner?.handle.cancel(formatTaskMessage(nextMessage));
                  return;
                }
                if (nextMessage !== undefined) {
                  cancel(nextMessage);
                }
              }),
            clear: finish(() => {
              if (shown) {
                shownSpinner?.handle.clear();
              }
            }),
          };
        }),
      promptText: (
        message: string,
        opts?: {
          validate?: (v: string) => string | undefined;
          defaultValue?: string;
          initialValue?: string;
        },
      ) =>
        Effect.gen(function* () {
          const validate = opts?.validate;
          /* clack prepends initialValue to piped input and a dumb terminal can't erase it. */
          const editable = tty.stdinIsTty && (yield* envValue("TERM")) !== "dumb";
          const value = yield* Effect.promise(() =>
            text({
              message,
              validate: validate ? (v: string | undefined) => validate(v ?? "") : undefined,
              defaultValue: opts?.defaultValue,
              initialValue: editable ? opts?.initialValue : undefined,
              placeholder: editable ? undefined : opts?.initialValue,
            }),
          );
          if (isCancel(value)) {
            cancel("Operation cancelled.");
            return yield* Effect.interrupt;
          }
          return value;
        }),
      promptPassword: (message: string) =>
        Effect.gen(function* () {
          const value = yield* Effect.promise(() => password({ message }));
          if (isCancel(value)) {
            cancel("Operation cancelled.");
            return yield* Effect.interrupt;
          }
          return typeof value === "string" ? value.trim() : "";
        }),
      promptConfirm: (message: string, opts?: { defaultValue?: boolean }) =>
        Effect.gen(function* () {
          const value = yield* Effect.promise(() =>
            confirm({
              message,
              initialValue: opts?.defaultValue,
            }),
          );
          if (isCancel(value)) {
            cancel("Operation cancelled.");
            return yield* Effect.interrupt;
          }
          return value;
        }),
      promptSelect,
      promptMultiSelect,
      progress: (opts: { max: number }) =>
        Effect.sync(() => {
          const bar = clackProgress({ max: opts.max, style: "heavy" });
          return {
            start: (msg: string) => Effect.sync(() => bar.start(msg)),
            advance: (step: number, msg?: string) => Effect.sync(() => bar.advance(step, msg)),
            message: (msg: string) => Effect.sync(() => bar.message(msg)),
            stop: (msg: string) => Effect.sync(() => bar.stop(msg)),
          };
        }),
      result: () => Effect.void,
      success: (message: string) => logAround(log.success, message),
      fail: (err: {
        code: string;
        message: string;
        detail?: string;
        suggestion?: string;
        entitlement?: PlanGateEntitlement;
      }) =>
        Effect.sync(() => {
          // A command failure is terminal, so a still-shown task spinner is dropped.
          if (activeSpinner !== undefined) {
            activeSpinner.handle.clear();
            activeSpinner.pauses = 0;
            activeSpinner = undefined;
          }
          if (err.entitlement !== undefined) {
            process.stderr.write(upgradeHint(err.entitlement.upgrade_url) + "\n");
          }
          // Bypasses clack's `log.error` framing (`│` guide + `■` icon): a
          // red-styled message on stderr, optionally followed by a suggestion.
          process.stderr.write(styleText("red", err.message) + "\n");
          if (err.detail !== undefined && err.detail !== err.message) {
            process.stderr.write(styleText("gray", err.detail) + "\n");
          }
          if (err.suggestion !== undefined) {
            process.stderr.write(err.suggestion + "\n");
          } else if (
            err.message !== CONTEXT_CANCELED_MESSAGE &&
            !process.argv.includes("--debug")
          ) {
            // Withheld for the canceled sentinel: declining a prompt is a
            // user decision, not something to troubleshoot.
            process.stderr.write(
              "Try rerunning the command with --debug to troubleshoot the error.\n",
            );
          }
        }),
      raw: (text: string, stream: "stdout" | "stderr" = "stdout") =>
        withSpinnerPaused(() => write(text, stream)),
      rawBytes: (bytes: Uint8Array, stream: "stdout" | "stderr" = "stdout") =>
        withSpinnerPaused(() => write(bytes, stream)),
    });
  }),
);
