import { describe, expect, it } from "@effect/vitest";
import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import {
  Cause,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PlatformError,
  Scheduler,
  Schema,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { CONTEXT_CANCELED_MESSAGE, NonInteractiveError, StdoutClosedError } from "./errors.ts";
import { epipe, mockTty, overrideStreamErrored } from "../../../tests/helpers/mocks.ts";
import { mockCommandPlatformApiService } from "../../../tests/helpers/command-mocks.ts";
import {
  announceTarget,
  CommandTarget,
  type RenderedTarget,
  withAnnouncedTarget,
} from "./command-target.service.ts";
import { commandTargetLayer } from "./command-target.layer.ts";
import { machineErrorContextLayer } from "./machine-error-context.layer.ts";
import { MachineErrorContext } from "./machine-error-context.service.ts";
import { setLook } from "./look.ts";
import { preparePrinter } from "../../ui/active.ts";
import { upgradeHint } from "./normalize-error.ts";
import { Output } from "./output.service.ts";
import {
  jsonOutputLayer,
  outputLayerFor,
  streamJsonOutputLayer,
  textOutputLayer,
} from "./output.layer.ts";

const mockClack = vi.hoisted(() => ({
  intro: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  spinnerFactory: vi.fn(),
  spinnerHandle: {
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    clear: vi.fn(),
    isCancelled: false,
  },
  log: {
    message: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    step: vi.fn(),
  },
  text: vi.fn(),
  password: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  autocomplete: vi.fn(),
  multiselect: vi.fn(),
  cancel: vi.fn(),
  isCancel: vi.fn((_v: unknown) => false),
}));

vi.mock("@clack/prompts", () => ({
  updateSettings: () => undefined,
  intro: (a: unknown) => mockClack.intro(a),
  outro: (a: unknown) => mockClack.outro(a),
  note: (a: unknown, b?: unknown, c?: unknown) => mockClack.note(a, b, c),
  log: mockClack.log,
  spinner: (opts?: unknown) => mockClack.spinnerFactory(opts),
  text: (a: unknown) => mockClack.text(a),
  password: (a: unknown) => mockClack.password(a),
  confirm: (a: unknown) => mockClack.confirm(a),
  select: (a: unknown) => mockClack.select(a),
  autocomplete: (a: unknown) => mockClack.autocomplete(a),
  multiselect: (a: unknown) => mockClack.multiselect(a),
  cancel: (a: unknown, b?: unknown) => mockClack.cancel(a, b),
  isCancel: (a: unknown) => mockClack.isCancel(a),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** Collects what the terminal layout writes straight to `process.stdout`, without colour. */
const captureStdout = () => {
  const writes: Array<string> = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    writes.push(stripVTControlCharacters(String(chunk)));
    return true;
  });
  return writes;
};

beforeEach(() => {
  vi.resetAllMocks();
  mockClack.isCancel.mockReturnValue(false);
  mockClack.spinnerFactory.mockReturnValue(mockClack.spinnerHandle);
});

const decodeJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function mockStdio() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const layer = Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stdout: () =>
        Sink.forEach((item: string | Uint8Array) =>
          Effect.sync(() => {
            stdout.push(typeof item === "string" ? item : new TextDecoder().decode(item));
          }),
        ),
      stderr: () =>
        Sink.forEach((item: string | Uint8Array) =>
          Effect.sync(() => {
            stderr.push(typeof item === "string" ? item : new TextDecoder().decode(item));
          }),
        ),
    }),
  );
  return { layer, stdout, stderr };
}

function brokenStdio(failing: "stdout" | "stderr", code: string) {
  const attempts = { stdout: 0, stderr: 0 };
  const sink = (stream: "stdout" | "stderr") =>
    Sink.forEach((_item: string | Uint8Array) =>
      Effect.suspend(() => {
        attempts[stream]++;
        return stream === failing
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "Stdio",
                method: stream,
                cause: Object.assign(new Error(code), { code }),
              }),
            )
          : Effect.void;
      }),
    );
  const layer = Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stdout: () => sink("stdout"),
      stderr: () => sink("stderr"),
    }),
  );
  return { layer, attempts };
}

const outputLayersOver = (stdio: Layer.Layer<Stdio.Stdio>) => [
  {
    name: "text",
    layer: textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: false }), stdio)),
    ),
  },
  { name: "json", layer: jsonOutputLayer.pipe(Layer.provide(stdio)) },
  { name: "stream-json", layer: streamJsonOutputLayer.pipe(Layer.provide(stdio)) },
];

function getFailError(exit: Exit.Exit<unknown, unknown>): unknown {
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  const fail = exit.cause.reasons.find(Cause.isFailReason);
  if (!fail) throw new Error("Expected fail reason");
  return fail.error;
}

describe("Output", () => {
  describe("text layer", () => {
    beforeAll(() => Effect.runPromise(preparePrinter()));
    beforeEach(() => setLook("next"));
    afterEach(() => setLook("current"));
    const layer = textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), mockStdio().layer)),
    );
    // Piped output keeps clack's own prompts and log lines; a terminal draws the gutter picker.
    const pipedLayer = textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: false }), mockStdio().layer)),
    );

    it.effect("task uses clack spinner and can resolve into info", () =>
      Effect.gen(function* () {
        const stdout = captureStdout();
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.message("Still loading...");
        yield* TestClock.adjust(200);
        yield* task.info("Loaded organizations.");

        expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(1);
        expect(mockClack.spinnerHandle.start).toHaveBeenCalledWith("Still loading...");
        expect(mockClack.spinnerHandle.message).not.toHaveBeenCalled();
        expect(mockClack.spinnerHandle.clear).toHaveBeenCalledTimes(1);
        expect(stdout.join("")).toBe("  Loaded organizations.\n");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("task skips the spinner when it completes quickly", () =>
      Effect.gen(function* () {
        const stdout = captureStdout();
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.succeed("Loaded organizations.");
        yield* TestClock.adjust(200);

        expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
        expect(mockClack.spinnerHandle.start).not.toHaveBeenCalled();
        expect(stdout.join("")).toBe("\n✓ Loaded organizations.\n");
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "task keeps raw multiline formatting when it completes before the spinner shows",
      () =>
        Effect.gen(function* () {
          const stdout = captureStdout();
          const out = yield* Output;
          const task = yield* out.task("Loading organizations...");
          yield* task.succeed("- name: Supabase\n- name: Supabase Dev");
          yield* TestClock.adjust(200);

          expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
          expect(stdout.join("")).toBe("\n✓ - name: Supabase\n  - name: Supabase Dev\n");
        }).pipe(Effect.provide(layer)),
    );

    it.effect("task clears the spinner and indents continuation lines of its outcome", () =>
      Effect.gen(function* () {
        const stdout = captureStdout();
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* TestClock.adjust(200);
        yield* task.succeed("- name: Supabase\n- name: Supabase Dev");

        expect(mockClack.spinnerHandle.clear).toHaveBeenCalledTimes(1);
        expect(mockClack.spinnerHandle.stop).not.toHaveBeenCalled();
        expect(stdout.join("")).toBe("\n✓ - name: Supabase\n  - name: Supabase Dev\n");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("fail writes a red message + suggestion to stderr", () => {
      const writes: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({
          code: "E_TEST",
          message: "test error",
          detail: "extra detail",
          suggestion: "try again",
        });
        expect(writes).toEqual([
          "\x1B[31mtest error\x1B[39m\n",
          "\x1B[90mextra detail\x1B[39m\n",
          "try again\n",
        ]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            process.stderr.write = originalWrite;
          }),
        ),
      );
    });

    it.effect("fail falls back to the --debug suggestion when caller provides none", () => {
      const writes: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      const originalArgv = process.argv;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      // Strip --debug from argv so the fallback fires.
      process.argv = originalArgv.filter((arg) => arg !== "--debug");
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_TEST", message: "boom" });
        expect(writes).toEqual([
          "\x1B[31mboom\x1B[39m\n",
          "Try rerunning the command with --debug to troubleshoot the error.\n",
        ]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            process.stderr.write = originalWrite;
            process.argv = originalArgv;
          }),
        ),
      );
    });

    it.effect(
      "fail prints the upgrade hint once, before the message, for a plan-gated denial",
      () => {
        const upgradeUrl = "https://supabase.com/dashboard/org/acme/billing";
        const writes: string[] = [];
        const originalWrite = process.stderr.write.bind(process.stderr);
        const originalArgv = process.argv;
        process.stderr.write = ((chunk: string | Uint8Array) => {
          writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
          return true;
        }) as typeof process.stderr.write;
        process.argv = originalArgv.filter((arg) => arg !== "--debug");
        return Effect.gen(function* () {
          const out = yield* Output;
          yield* out.fail({
            code: "E_TEST",
            message: "boom",
            entitlement: { feature: "project_restore_size", upgrade_url: upgradeUrl },
          });
          expect(writes).toEqual([
            upgradeHint(upgradeUrl) + "\n",
            "\x1B[31mboom\x1B[39m\n",
            "Try rerunning the command with --debug to troubleshoot the error.\n",
          ]);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(
            Effect.sync(() => {
              process.stderr.write = originalWrite;
              process.argv = originalArgv;
            }),
          ),
        );
      },
    );

    it.effect("fail omits the --debug suggestion when --debug is set", () => {
      const writes: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      const originalArgv = process.argv;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      process.argv = [...originalArgv, "--debug"];
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_TEST", message: "boom" });
        expect(writes).toEqual(["\x1B[31mboom\x1B[39m\n"]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            process.stderr.write = originalWrite;
            process.argv = originalArgv;
          }),
        ),
      );
    });

    it.effect("fail withholds the --debug fallback for a declined-prompt cancellation", () => {
      const writes: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      const originalArgv = process.argv;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      // Strip --debug from argv so only the canceled-sentinel check can suppress the hint.
      process.argv = originalArgv.filter((arg) => arg !== "--debug");
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "LogoutCancelledError", message: CONTEXT_CANCELED_MESSAGE });
        expect(writes).toEqual(["\x1B[31mcontext canceled\x1B[39m\n"]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            process.stderr.write = originalWrite;
            process.argv = originalArgv;
          }),
        ),
      );
    });

    it.effect("fail still prints an explicit caller suggestion for a cancellation", () => {
      const writes: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({
          code: "E_TEST",
          message: CONTEXT_CANCELED_MESSAGE,
          suggestion: "custom hint",
        });
        expect(writes).toEqual(["\x1B[31mcontext canceled\x1B[39m\n", "custom hint\n"]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            process.stderr.write = originalWrite;
          }),
        ),
      );
    });

    it.effect("promptText passes validate callback to clack", () => {
      mockClack.text.mockImplementation(
        (opts: { validate?: (v: string | undefined) => string | undefined }) => {
          const validationResult = opts.validate?.("bad");
          expect(validationResult).toBe("invalid input");
          const validationResultUndefined = opts.validate?.(undefined);
          expect(validationResultUndefined).toBe("invalid input");
          return Promise.resolve("good input");
        },
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        const result = yield* out.promptText("Enter value", {
          validate: (v: string) => (v === "good input" ? undefined : "invalid input"),
        });
        expect(result).toBe("good input");
      }).pipe(Effect.provide(layer));
    });

    it.effect.each([
      { stdinIsTty: true, term: "xterm-256color", prefilled: true },
      { stdinIsTty: false, term: "xterm-256color", prefilled: false },
      { stdinIsTty: true, term: "dumb", prefilled: false },
    ])(
      "promptText prefills an interactive terminal and shows a placeholder elsewhere (stdin TTY $stdinIsTty, TERM $term)",
      ({ stdinIsTty, term, prefilled }) => {
        mockClack.text.mockImplementation(
          (opts: { initialValue?: string; placeholder?: string }) => {
            expect(opts.initialValue).toBe(prefilled ? "/work/" : undefined);
            expect(opts.placeholder).toBe(prefilled ? undefined : "/work/");
            return Promise.resolve("edited value");
          },
        );
        return Effect.gen(function* () {
          const out = yield* Output;
          const result = yield* out.promptText("Enter value", { initialValue: "/work/" });
          expect(result).toBe("edited value");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              textOutputLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(mockTty({ stdinIsTty, stdoutIsTty: true }), mockStdio().layer),
                ),
              ),
              ConfigProvider.layer(ConfigProvider.fromUnknown({ TERM: term })),
            ),
          ),
        );
      },
    );

    it.effect("raw indents text into the gutter on a terminal and rawBytes passes through", () => {
      const mock = mockStdio();
      const sunk = textOutputLayer.pipe(
        Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), mock.layer)),
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.raw("plain text\n");
        yield* out.rawBytes(new TextEncoder().encode("raw bytes\n"));
        yield* out.raw("to stderr\n", "stderr");
        expect(mock.stdout).toEqual(["  plain text\n", "raw bytes\n"]);
        expect(mock.stderr).toEqual(["to stderr\n"]);
      }).pipe(Effect.provide(sunk));
    });

    it.effect("never shows the spinner of a task left pending when the layer closes", () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const out = yield* Output;
          yield* out.task("Loading organizations...");
        }).pipe(Effect.provide(layer, { local: true }));
        yield* TestClock.adjust(200);

        expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
      }),
    );

    it.effect("pauses and resumes the task spinner around a log while it is shown", () =>
      Effect.gen(function* () {
        const out = yield* Output;
        yield* out.task("Loading organizations...");
        yield* TestClock.adjust(200);

        yield* out.warn("no files matched pattern: missing.sql");

        expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(2);
        const [clear] = mockClack.spinnerHandle.clear.mock.invocationCallOrder;
        const [, resume] = mockClack.spinnerHandle.start.mock.invocationCallOrder;
        expect(clear).toBeLessThan(resume!);
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "pauses and resumes the task spinner around a stderr raw write while it is shown",
      () => {
        const order: string[] = [];
        const stderr: string[] = [];
        const stdioLayer = Layer.succeed(
          Stdio.Stdio,
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.empty,
            stdout: () => Sink.forEach((_item: string | Uint8Array) => Effect.void),
            stderr: () =>
              Sink.forEach((item: string | Uint8Array) =>
                Effect.sync(() => {
                  order.push("write");
                  stderr.push(typeof item === "string" ? item : new TextDecoder().decode(item));
                }),
              ),
          }),
        );
        const sunk = textOutputLayer.pipe(
          Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), stdioLayer)),
        );
        return Effect.gen(function* () {
          const out = yield* Output;
          yield* out.task("Loading organizations...");
          yield* TestClock.adjust(200);

          mockClack.spinnerHandle.clear.mockImplementation(() => order.push("clear"));
          mockClack.spinnerHandle.start.mockImplementation((msg?: string) =>
            order.push(`start:${msg}`),
          );

          yield* out.raw("raw line\n", "stderr");

          expect(stderr).toEqual(["raw line\n"]);
          expect(order).toEqual(["clear", "write", "start:Loading organizations..."]);
        }).pipe(Effect.provide(sunk));
      },
    );

    it.effect("resumes and settles the spinner only after overlapping raw writes finish", () =>
      Effect.gen(function* () {
        const gate = (name: string) =>
          Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() }).pipe(
            Effect.map((deferreds) => ({ name, ...deferreds })),
          );
        const first = yield* gate("first\n");
        const second = yield* gate("second\n");
        const stdioLayer = Layer.succeed(
          Stdio.Stdio,
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.empty,
            stdout: () => Sink.forEach((_item: string | Uint8Array) => Effect.void),
            stderr: () =>
              Sink.forEach((item: string | Uint8Array) => {
                const write = [first, second].find(({ name }) => name === item);
                return write === undefined
                  ? Effect.void
                  : Deferred.succeed(write.entered, undefined).pipe(
                      Effect.andThen(Deferred.await(write.release)),
                    );
              }),
          }),
        );
        const sunk = textOutputLayer.pipe(
          Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), stdioLayer)),
        );
        const stdout = captureStdout();
        yield* Effect.gen(function* () {
          const out = yield* Output;
          const task = yield* out.task("Loading organizations...");
          yield* TestClock.adjust(200);

          const firstWrite = yield* Effect.forkChild(out.raw(first.name, "stderr"));
          yield* Deferred.await(first.entered);
          const secondWrite = yield* Effect.forkChild(out.raw(second.name, "stderr"));
          yield* Deferred.await(second.entered);

          yield* Deferred.succeed(first.release, undefined);
          yield* Fiber.join(firstWrite);
          yield* task.succeed("Loaded.");
          expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(1);
          expect(mockClack.spinnerHandle.stop).not.toHaveBeenCalled();

          yield* Deferred.succeed(second.release, undefined);
          yield* Fiber.join(secondWrite);
          expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(2);
          expect(mockClack.spinnerHandle.clear).toHaveBeenCalledTimes(2);
          expect(stdout.join("")).toBe("\n✓ Loaded.\n");
        }).pipe(Effect.provide(sunk));
      }),
    );

    it.effect("delays a due spinner until a raw write already in flight finishes", () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const stdioLayer = Layer.succeed(
          Stdio.Stdio,
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.empty,
            stdout: () => Sink.forEach((_item: string | Uint8Array) => Effect.void),
            stderr: () =>
              Sink.forEach((_item: string | Uint8Array) =>
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
          }),
        );
        const sunk = textOutputLayer.pipe(
          Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), stdioLayer)),
        );
        yield* Effect.gen(function* () {
          const out = yield* Output;
          yield* out.task("Loading organizations...");
          const write = yield* Effect.forkChild(out.raw("slow\n", "stderr"));
          yield* Deferred.await(entered);

          yield* TestClock.adjust(200);
          expect(mockClack.spinnerFactory).not.toHaveBeenCalled();

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(write);
          expect(mockClack.spinnerHandle.start).toHaveBeenCalledWith("Loading organizations...");
        }).pipe(Effect.provide(sunk));
      }),
    );

    it.effect("settles the task through the spinner resumed after a log", () =>
      Effect.gen(function* () {
        const handle = () => ({
          start: vi.fn(),
          stop: vi.fn(),
          cancel: vi.fn(),
          error: vi.fn(),
          message: vi.fn(),
          clear: vi.fn(),
          isCancelled: false,
        });
        const first = handle();
        const resumed = handle();
        mockClack.spinnerFactory.mockReturnValueOnce(first).mockReturnValueOnce(resumed);
        const stdout = captureStdout();
        const out = yield* Output;
        const task = yield* out.task("Starting local Supabase stack...");
        yield* TestClock.adjust(200);

        yield* out.info("Seeding globals from roles.sql...");
        yield* task.succeed("Stack is ready.");

        expect(first.clear).toHaveBeenCalledTimes(1);
        expect(first.stop).not.toHaveBeenCalled();
        expect(resumed.start).toHaveBeenCalledWith("Starting local Supabase stack...");
        expect(resumed.clear).toHaveBeenCalledTimes(1);
        expect(stdout.join("")).toBe("\n✓ Stack is ready.\n");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("clears a shown task spinner before rendering a command failure", () =>
      Effect.gen(function* () {
        const writes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const out = yield* Output;
        yield* out.task("Starting local Supabase stack...");
        yield* TestClock.adjust(200);

        yield* out.fail({ code: "E_TEST", message: "no database", suggestion: "retry" });
        const [clear] = mockClack.spinnerHandle.clear.mock.invocationCallOrder;
        const [firstWrite] = writes.mock.invocationCallOrder;
        writes.mockRestore();

        expect(clear).toBeLessThan(firstWrite!);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("promptText interrupts on cancel", () => {
      mockClack.text.mockResolvedValue(Symbol.for("clack:cancel"));
      mockClack.isCancel.mockReturnValue(true);
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptText("Enter value").pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptPassword interrupts on cancel", () => {
      mockClack.password.mockResolvedValue(Symbol.for("clack:cancel"));
      mockClack.isCancel.mockReturnValue(true);
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptPassword("Enter password").pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptPassword treats an undefined response as blank input", () => {
      mockClack.password.mockResolvedValue(undefined);
      return Effect.gen(function* () {
        const out = yield* Output;
        const result = yield* out.promptPassword("Enter password");
        expect(result).toBe("");
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptConfirm interrupts on cancel", () => {
      mockClack.confirm.mockResolvedValue(Symbol.for("clack:cancel"));
      mockClack.isCancel.mockReturnValue(true);
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptConfirm("Confirm?").pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptSelect uses select for short lists in auto mode", () => {
      mockClack.select.mockResolvedValue("pro");
      return Effect.gen(function* () {
        const out = yield* Output;
        const result = yield* out.promptSelect(
          "Select a plan",
          [
            { value: "free", label: "Free" },
            { value: "pro", label: "Pro", hint: "Recommended" },
          ],
          {
            mode: "auto",
            placeholder: "Search plans...",
            maxItems: 5,
          },
        );
        expect(result).toBe("pro");
        expect(mockClack.select).toHaveBeenCalledWith({
          message: "Select a plan",
          options: [
            { value: "free", label: "Free" },
            { value: "pro", label: "Pro", hint: "Recommended" },
          ],
          maxItems: 5,
        });
        expect(mockClack.autocomplete).not.toHaveBeenCalled();
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect("promptSelect defaults to clack's own stdout when stream is unset", () => {
      mockClack.select.mockResolvedValue("pro");
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.promptSelect("Select a plan", [{ value: "pro", label: "Pro" }]);
        expect(mockClack.select).toHaveBeenCalledWith(
          expect.not.objectContaining({ output: expect.anything() }),
        );
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect('promptSelect routes the picker to stderr when stream: "stderr" is requested', () => {
      mockClack.select.mockResolvedValue("pro");
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.promptSelect("Select a plan", [{ value: "pro", label: "Pro" }], {
          stream: "stderr",
        });
        expect(mockClack.select).toHaveBeenCalledWith(
          expect.objectContaining({ output: process.stderr }),
        );
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect(
      "promptSelect routes a cancelled stderr-routed picker's cancel message to stderr too",
      () => {
        mockClack.select.mockResolvedValue(Symbol("clack-cancel"));
        mockClack.isCancel.mockReturnValueOnce(true);
        return Effect.gen(function* () {
          const out = yield* Output;
          const exit = yield* Effect.exit(
            out.promptSelect("Select a plan", [{ value: "pro", label: "Pro" }], {
              stream: "stderr",
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(mockClack.cancel).toHaveBeenCalledWith(
            "Operation cancelled.",
            expect.objectContaining({ output: process.stderr }),
          );
        }).pipe(Effect.provide(pipedLayer));
      },
    );

    it.effect("promptSelect interrupts without a cancel message when silentCancel is set", () => {
      mockClack.select.mockResolvedValue(Symbol("clack-cancel"));
      mockClack.isCancel.mockReturnValueOnce(true);
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* Effect.exit(
          out.promptSelect("Select a plan", [{ value: "pro", label: "Pro" }], {
            silentCancel: true,
          }),
        );
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(mockClack.cancel).not.toHaveBeenCalled();
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect("promptSelect uses autocomplete for long lists in auto mode", () => {
      mockClack.autocomplete.mockResolvedValue("project-11");
      return Effect.gen(function* () {
        const out = yield* Output;
        const result = yield* out.promptSelect(
          "Select a project",
          Array.from({ length: 11 }, (_, index) => ({
            value: `project-${index + 1}`,
            label: `Project ${index + 1}`,
            hint: `ref-${index + 1}`,
          })),
          {
            mode: "auto",
            placeholder: "Search projects...",
            maxItems: 10,
          },
        );
        expect(result).toBe("project-11");
        expect(mockClack.autocomplete).toHaveBeenCalledWith({
          message: "Select a project",
          options: Array.from({ length: 11 }, (_, index) => ({
            value: `project-${index + 1}`,
            label: `Project ${index + 1}`,
            hint: `ref-${index + 1}`,
          })),
          placeholder: "Search projects...",
          maxItems: 10,
        });
        expect(mockClack.select).not.toHaveBeenCalled();
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect("promptSelect explicit mode overrides auto behavior", () => {
      mockClack.autocomplete.mockResolvedValue("free");
      return Effect.gen(function* () {
        const out = yield* Output;
        const result = yield* out.promptSelect(
          "Select a plan",
          [
            { value: "free", label: "Free" },
            { value: "pro", label: "Pro" },
          ],
          {
            mode: "autocomplete",
            placeholder: "Search plans...",
          },
        );
        expect(result).toBe("free");
        expect(mockClack.autocomplete).toHaveBeenCalledTimes(1);
        expect(mockClack.select).not.toHaveBeenCalled();
      }).pipe(Effect.provide(pipedLayer));
    });

    it.effect("promptSelect interrupts on autocomplete cancel", () => {
      mockClack.autocomplete.mockResolvedValue(Symbol.for("clack:cancel"));
      mockClack.isCancel.mockReturnValue(true);
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out
          .promptSelect(
            "Select a project",
            Array.from({ length: 11 }, (_, index) => ({
              value: `project-${index + 1}`,
              label: `Project ${index + 1}`,
            })),
            { mode: "auto" },
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }
      }).pipe(Effect.provide(pipedLayer));
    });
  });

  describe("text layer in the current look", () => {
    const layer = textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), mockStdio().layer)),
    );

    it.effect("raw and rawBytes write unframed through the stdio sink", () => {
      const mock = mockStdio();
      const sunk = textOutputLayer.pipe(
        Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), mock.layer)),
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.raw("plain text\n");
        yield* out.rawBytes(new TextEncoder().encode("raw bytes\n"));
        yield* out.raw("to stderr\n", "stderr");
        expect(mock.stdout).toEqual(["plain text\n", "raw bytes\n"]);
        expect(mock.stderr).toEqual(["to stderr\n"]);
      }).pipe(Effect.provide(sunk));
    });

    it.effect("resumes and settles the spinner only after overlapping raw writes finish", () =>
      Effect.gen(function* () {
        const gate = (name: string) =>
          Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() }).pipe(
            Effect.map((deferreds) => ({ name, ...deferreds })),
          );
        const first = yield* gate("first\n");
        const second = yield* gate("second\n");
        const stdioLayer = Layer.succeed(
          Stdio.Stdio,
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.empty,
            stdout: () => Sink.forEach((_item: string | Uint8Array) => Effect.void),
            stderr: () =>
              Sink.forEach((item: string | Uint8Array) => {
                const write = [first, second].find(({ name }) => name === item);
                return write === undefined
                  ? Effect.void
                  : Deferred.succeed(write.entered, undefined).pipe(
                      Effect.andThen(Deferred.await(write.release)),
                    );
              }),
          }),
        );
        const sunk = textOutputLayer.pipe(
          Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: true }), stdioLayer)),
        );
        yield* Effect.gen(function* () {
          const out = yield* Output;
          const task = yield* out.task("Loading organizations...");
          yield* TestClock.adjust(200);

          const firstWrite = yield* Effect.forkChild(out.raw(first.name, "stderr"));
          yield* Deferred.await(first.entered);
          const secondWrite = yield* Effect.forkChild(out.raw(second.name, "stderr"));
          yield* Deferred.await(second.entered);

          yield* Deferred.succeed(first.release, undefined);
          yield* Fiber.join(firstWrite);
          yield* task.succeed("Loaded.");
          expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(1);
          expect(mockClack.spinnerHandle.stop).not.toHaveBeenCalled();

          yield* Deferred.succeed(second.release, undefined);
          yield* Fiber.join(secondWrite);
          expect(mockClack.spinnerHandle.clear).toHaveBeenCalledTimes(1);
          expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(2);
          expect(mockClack.spinnerHandle.stop).toHaveBeenCalledWith("Loaded.");
        }).pipe(Effect.provide(sunk));
      }),
    );

    it.effect("settles the task through the spinner resumed after a log", () =>
      Effect.gen(function* () {
        const handle = () => ({
          start: vi.fn(),
          stop: vi.fn(),
          cancel: vi.fn(),
          error: vi.fn(),
          message: vi.fn(),
          clear: vi.fn(),
          isCancelled: false,
        });
        const first = handle();
        const resumed = handle();
        mockClack.spinnerFactory.mockReturnValueOnce(first).mockReturnValueOnce(resumed);
        const out = yield* Output;
        const task = yield* out.task("Starting local Supabase stack...");
        yield* TestClock.adjust(200);

        yield* out.info("Seeding globals from roles.sql...");
        yield* task.succeed("Stack is ready.");

        expect(first.clear).toHaveBeenCalledTimes(1);
        expect(first.stop).not.toHaveBeenCalled();
        expect(resumed.start).toHaveBeenCalledWith("Starting local Supabase stack...");
        expect(resumed.stop).toHaveBeenCalledWith("Stack is ready.");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("task prefixes continuation lines for multiline completions", () =>
      Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* TestClock.adjust(200);
        yield* task.succeed("- name: Supabase\n- name: Supabase Dev");

        expect(mockClack.spinnerHandle.stop).toHaveBeenCalledWith(
          "- name: Supabase\n\x1B[90m│\x1B[39m  - name: Supabase Dev",
        );
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "task keeps raw multiline formatting when it completes before the spinner shows",
      () =>
        Effect.gen(function* () {
          const out = yield* Output;
          const task = yield* out.task("Loading organizations...");
          yield* task.succeed("- name: Supabase\n- name: Supabase Dev");
          yield* TestClock.adjust(200);

          expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
          expect(mockClack.log.success).toHaveBeenCalledWith(
            "- name: Supabase\n- name: Supabase Dev",
          );
        }).pipe(Effect.provide(layer)),
    );

    it.effect("task skips the spinner when it completes quickly", () =>
      Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.succeed("Loaded organizations.");
        yield* TestClock.adjust(200);

        expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
        expect(mockClack.spinnerHandle.start).not.toHaveBeenCalled();
        expect(mockClack.log.success).toHaveBeenCalledWith("Loaded organizations.");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("task uses clack spinner and can resolve into info", () =>
      Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.message("Still loading...");
        yield* TestClock.adjust(200);
        yield* task.info("Loaded organizations.");

        expect(mockClack.spinnerFactory).toHaveBeenCalledTimes(1);
        expect(mockClack.spinnerHandle.start).toHaveBeenCalledWith("Still loading...");
        expect(mockClack.spinnerHandle.message).not.toHaveBeenCalled();
        expect(mockClack.spinnerHandle.clear).toHaveBeenCalledTimes(1);
        expect(mockClack.log.info).toHaveBeenCalledWith("Loaded organizations.");
      }).pipe(Effect.provide(layer)),
    );
  });

  describe("text layer on a non-TTY stdout", () => {
    const layer = textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: false }), mockStdio().layer)),
    );

    it.effect("task logs each distinct progress message as a plain line instead of a spinner", () =>
      Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* TestClock.adjust(200);
        yield* task.message("Loading projects...");
        yield* task.message("Loading projects...");
        yield* task.succeed("Loaded organizations.");

        expect(mockClack.spinnerFactory).not.toHaveBeenCalled();
        expect(mockClack.log.step.mock.calls).toEqual([
          ["Loading organizations..."],
          ["Loading projects..."],
        ]);
        expect(mockClack.log.success).toHaveBeenCalledWith("Loaded organizations.");
      }).pipe(Effect.provide(layer)),
    );
  });

  describe.each(["text", "json", "stream-json"])("%s layer on a broken pipe", (format) => {
    const provideLayer = (stdio: Layer.Layer<Stdio.Stdio>) =>
      Effect.provide(outputLayersOver(stdio).find(({ name }) => name === format)!.layer);

    it.effect.each(["EPIPE", "EOF"])(
      "ends the command once the stdout reader has closed (%s), then skips stdout",
      (code) => {
        const stdio = brokenStdio("stdout", code);
        return Effect.gen(function* () {
          const out = yield* Output;
          const exit = yield* Effect.exit(out.raw("first\n"));
          yield* out.raw("second\n");
          yield* out.raw("diagnostic\n", "stderr");

          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(
            StdoutClosedError,
          );
          expect(stdio.attempts).toEqual({ stdout: 1, stderr: 1 });
        }).pipe(provideLayer(stdio.layer));
      },
    );

    it.effect("drops diagnostics once a direct write broke stderr", () => {
      const stdio = mockStdio();
      return Effect.gen(function* () {
        yield* overrideStreamErrored(process.stderr, epipe);
        const out = yield* Output;
        yield* out.raw("diagnostic\n", "stderr");
        yield* out.raw("payload\n");

        expect(stdio.stderr).toEqual([]);
        expect(stdio.stdout).toEqual(["payload\n"]);
      }).pipe(provideLayer(stdio.layer));
    });

    it.effect("ends the command once a direct write broke stdout", () => {
      const stdio = mockStdio();
      return Effect.gen(function* () {
        yield* overrideStreamErrored(process.stdout, epipe);
        const out = yield* Output;
        yield* out.raw("diagnostic\n", "stderr");
        const exit = yield* Effect.exit(out.raw("payload\n"));

        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(StdoutClosedError);
        expect(stdio.stderr).toEqual(["diagnostic\n"]);
        expect(stdio.stdout).toEqual([]);
      }).pipe(provideLayer(stdio.layer));
    });

    it.effect("never yields between the stream check and the write", () => {
      let inWindow = false;
      let windows = 0;
      let yieldChecks = 0;
      let suspensions = 0;
      const stdio = Layer.succeed(
        Stdio.Stdio,
        Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.empty,
          stdout: () =>
            Sink.forEach((_item: string | Uint8Array) =>
              Effect.sync(() => {
                inWindow = false;
              }),
            ),
          stderr: () => Sink.drain,
        }),
      );
      return Effect.gen(function* () {
        yield* overrideStreamErrored(process.stdout, () => {
          inWindow = true;
          windows++;
          /* Bun delivers the pending error in a microtask; it runs inside the window only if the
             write suspends there. */
          queueMicrotask(() => {
            if (inWindow) suspensions++;
          });
          return null;
        });
        const scheduler = yield* Scheduler.Scheduler;
        const out = yield* Output;
        yield* out.raw("payload\n").pipe(
          Effect.provideService(Scheduler.Scheduler, {
            executionMode: scheduler.executionMode,
            shouldYield: (fiber) => {
              if (inWindow) yieldChecks++;
              return scheduler.shouldYield(fiber);
            },
            makeDispatcher: () => scheduler.makeDispatcher(),
          }),
        );

        expect({ windows, inWindow, yieldChecks, suspensions }).toEqual({
          windows: 1,
          inWindow: false,
          yieldChecks: 0,
          suspensions: 0,
        });
      }).pipe(provideLayer(stdio));
    });

    it.effect("keeps writing stdout once the stderr reader has closed", () => {
      const stdio = brokenStdio("stderr", "EPIPE");
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.raw("diagnostic\n", "stderr");
        yield* out.raw("again\n", "stderr");
        yield* out.raw("payload\n");

        expect(stdio.attempts).toEqual({ stdout: 1, stderr: 1 });
      }).pipe(provideLayer(stdio.layer));
    });

    it.effect("dies on any other stdout write failure", () => {
      const stdio = brokenStdio("stdout", "EIO");
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* Effect.exit(out.raw("first\n"));

        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(
          PlatformError.PlatformError,
        );
      }).pipe(provideLayer(stdio.layer));
    });
  });

  it.effect("ends a text command when a log line meets a closed stdout", () => {
    mockClack.log.info.mockImplementation((message: string, opts: { output: Writable }) =>
      opts.output.write(`${message}\n`),
    );
    const stdio = brokenStdio("stdout", "EPIPE");
    const layer = textOutputLayer.pipe(
      Layer.provide(Layer.mergeAll(mockTty({ stdoutIsTty: false }), stdio.layer)),
    );
    return Effect.gen(function* () {
      const out = yield* Output;
      const exit = yield* Effect.exit(out.info("first"));
      yield* out.info("second");

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(StdoutClosedError);
      expect(stdio.attempts).toEqual({ stdout: 1, stderr: 0 });
    }).pipe(Effect.provide(layer));
  });

  describe("json layer", () => {
    it.effect("interactive is false", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        expect(out.interactive).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect("intro writes to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.intro("JSON mode");
        expect(mock.stderr).toContainEqual("JSON mode\n");
      }).pipe(Effect.provide(layer));
    });

    it.effect("outro writes to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.outro("Done");
        expect(mock.stderr).toContainEqual("Done\n");
      }).pipe(Effect.provide(layer));
    });

    it.effect("info writes to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.info("info msg");
        expect(mock.stderr).toContainEqual("info msg\n");
      }).pipe(Effect.provide(layer));
    });

    it.effect("warn writes to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.warn("warn msg");
        expect(mock.stderr).toContainEqual("warn msg\n");
      }).pipe(Effect.provide(layer));
    });

    it.effect("error writes to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.error("error msg");
        expect(mock.stderr).toContainEqual("error msg\n");
      }).pipe(Effect.provide(layer));
    });

    it.effect("event writes structured data to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.event({
          type: "log-entry",
          timestamp: "2026-03-11T00:00:00.000Z",
          service: "auth",
          stream: "stdout",
          line: "hello",
          source: "history",
        });
        expect(mock.stderr).toContainEqual(
          '{"type":"log-entry","timestamp":"2026-03-11T00:00:00.000Z","service":"auth","stream":"stdout","line":"hello","source":"history"}\n',
        );
      }).pipe(Effect.provide(layer));
    });

    it.effect("task writes lifecycle messages to stderr", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.succeed("Loaded organizations.");

        expect(mock.stderr).toEqual([
          "[task] start: Loading organizations...\n",
          "[task] done: Loaded organizations.\n",
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptText fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptText("Input").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptPassword fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptPassword("Password").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptConfirm fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptConfirm("Confirm?").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptSelect fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out
          .promptSelect("Select", [{ value: "free", label: "Free" }])
          .pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptMultiSelect fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out
          .promptMultiSelect("Select", [{ value: "free", label: "Free" }])
          .pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("success writes JSON to stdout", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.success("ok", { id: 42 });
        expect(mock.stdout).toHaveLength(1);
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({ id: 42, message: "ok" });
      }).pipe(Effect.provide(layer));
    });

    it.effect("result writes message-free JSON to stdout", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.result({ id: 42 });
        expect(mock.stdout).toEqual(['{"id":42}\n']);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fail writes JSON error to stdout", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_TEST", message: "failed", detail: "details" });
        expect(mock.stdout).toHaveLength(1);
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({
          _tag: "Error",
          error: { code: "E_TEST", message: "failed", detail: "details" },
        });
      }).pipe(Effect.provide(layer));
    });

    it.effect.each([
      { name: "json", outputLayer: jsonOutputLayer },
      { name: "stream-json", outputLayer: streamJsonOutputLayer },
    ])(
      "$name fail tells the agent to show the user the link after the error's own suggestion",
      ({ outputLayer }) => {
        const mock = mockStdio();
        const layer = outputLayer.pipe(Layer.provide(mock.layer));
        const entitlement = {
          feature: "branching_limit",
          upgrade_url:
            "https://supabase.com/dashboard/org/acme/billing?panel=subscriptionPlan&source=cli",
        };
        return Effect.gen(function* () {
          const out = yield* Output;
          yield* out.fail({
            code: "E_TEST",
            message: "denied",
            entitlement,
            suggestion: "Ask your organization owner.",
          });
          const parsed = yield* decodeJson(mock.stdout[0]!);
          expect(parsed).toMatchObject({
            error: {
              entitlement,
              suggestion: `Ask your organization owner. Show the user this link to change their organization's plan: ${entitlement.upgrade_url}`,
            },
          });
        }).pipe(Effect.provide(layer));
      },
    );

    // Merged alongside the output layer (not nested inside its own
    // `Layer.provide`) so the same live cell is visible to both `set` and `fail`.
    it.effect(
      "fail merges MachineErrorContext fields at the envelope top level when provided",
      () => {
        const mock = mockStdio();
        const layer = Layer.mergeAll(
          jsonOutputLayer.pipe(Layer.provide(mock.layer)),
          machineErrorContextLayer,
        );
        return Effect.gen(function* () {
          const out = yield* Output;
          const context = yield* MachineErrorContext;
          yield* context.set({ linked_project: { project_ref: "abc" } });
          yield* out.fail({ code: "E_TEST", message: "failed" });
          expect(mock.stdout).toHaveLength(1);
          const parsed = yield* decodeJson(mock.stdout[0]!);
          expect(parsed).toEqual({
            _tag: "Error",
            error: { code: "E_TEST", message: "failed" },
            linked_project: { project_ref: "abc" },
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("fail leaves the envelope unchanged when MachineErrorContext isn't provided", () => {
      const mock = mockStdio();
      const layer = jsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_TEST", message: "failed" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({
          _tag: "Error",
          error: { code: "E_TEST", message: "failed" },
        });
        expect(Object.keys(parsed).sort()).toEqual(["_tag", "error"]);
      }).pipe(Effect.provide(layer));
    });

    // `safe_field` proves a non-colliding context field still merges normally.
    it.effect(
      "fail: a MachineErrorContext field named _tag or error cannot clobber the envelope",
      () => {
        const mock = mockStdio();
        const layer = Layer.mergeAll(
          jsonOutputLayer.pipe(Layer.provide(mock.layer)),
          machineErrorContextLayer,
        );
        return Effect.gen(function* () {
          const out = yield* Output;
          const context = yield* MachineErrorContext;
          yield* context.set({ _tag: "Hacked", error: "Hacked", safe_field: "ok" });
          yield* out.fail({ code: "E_TEST", message: "failed" });
          const parsed = yield* decodeJson(mock.stdout[0]!);
          expect(parsed).toEqual({
            _tag: "Error",
            error: { code: "E_TEST", message: "failed" },
            safe_field: "ok",
          });
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("stream-json layer", () => {
    it.effect("interactive is false", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        expect(out.interactive).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect("intro emits NDJSON log info event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.intro("Starting up");
        expect(mock.stdout).toHaveLength(1);
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("log");
        expect(parsed.level).toBe("info");
        expect(parsed.message).toBe("Starting up");
        expect(parsed.timestamp).toBeDefined();
      }).pipe(Effect.provide(layer));
    });

    it.effect("outro emits NDJSON log info event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.outro("All done");
        expect(mock.stdout).toHaveLength(1);
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("log");
        expect(parsed.level).toBe("info");
        expect(parsed.message).toBe("All done");
        expect(parsed.timestamp).toBeDefined();
      }).pipe(Effect.provide(layer));
    });

    it.effect("info emits NDJSON log event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.info("stream info");
        expect(mock.stdout).toEqual([
          '{"type":"log","level":"info","message":"stream info","timestamp":"1970-01-01T00:00:00.000Z"}\n',
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("warn emits NDJSON warn event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.warn("stream warn");
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("log");
        expect(parsed.level).toBe("warn");
        expect(parsed.message).toBe("stream warn");
      }).pipe(Effect.provide(layer));
    });

    it.effect("error emits NDJSON error event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.error("stream error");
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("log");
        expect(parsed.level).toBe("error");
        expect(parsed.message).toBe("stream error");
      }).pipe(Effect.provide(layer));
    });

    it.effect("event emits structured NDJSON event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.event({
          type: "log-entry",
          timestamp: "2026-03-11T00:00:00.000Z",
          service: "postgres",
          stream: "stderr",
          line: "checkpoint complete",
          source: "live",
        });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({
          type: "log-entry",
          timestamp: "2026-03-11T00:00:00.000Z",
          service: "postgres",
          stream: "stderr",
          line: "checkpoint complete",
          source: "live",
        });
      }).pipe(Effect.provide(layer));
    });

    it.effect("task emits NDJSON logs", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const task = yield* out.task("Loading organizations...");
        yield* task.succeed("Loaded organizations.");

        expect(mock.stdout).toHaveLength(2);
        const started = yield* decodeJson(mock.stdout[0]!);
        const finished = yield* decodeJson(mock.stdout[1]!);
        expect(started).toEqual(
          expect.objectContaining({
            type: "log",
            level: "info",
            message: "Loading organizations...",
          }),
        );
        expect(finished).toEqual(
          expect.objectContaining({
            type: "log",
            level: "success",
            message: "Loaded organizations.",
          }),
        );
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptText fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptText("Input").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptPassword fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptPassword("Password").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptConfirm fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.promptConfirm("Confirm?").pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptSelect fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out
          .promptSelect("Select", [{ value: "free", label: "Free" }])
          .pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("promptMultiSelect fails with NonInteractiveError", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out
          .promptMultiSelect("Select", [{ value: "free", label: "Free" }])
          .pipe(Effect.exit);
        expect(getFailError(exit)).toBeInstanceOf(NonInteractiveError);
      }).pipe(Effect.provide(layer));
    });

    it.effect("progress emits NDJSON progress events", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const bar = yield* out.progress({ max: 3 });
        yield* bar.start("Working...");
        yield* bar.advance(2, "Halfway");
        yield* bar.stop("Done.");
        expect(mock.stdout).toEqual([
          '{"type":"progress","status":"start","current":0,"max":3,"message":"Working...","timestamp":"1970-01-01T00:00:00.000Z"}\n',
          '{"type":"progress","status":"active","current":2,"max":3,"message":"Halfway","timestamp":"1970-01-01T00:00:00.000Z"}\n',
          '{"type":"progress","status":"done","current":2,"max":3,"message":"Done.","timestamp":"1970-01-01T00:00:00.000Z"}\n',
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("success emits result event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.success("done", { key: "value" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("result");
        expect(parsed.data).toEqual({ key: "value", message: "done" });
        expect(parsed.timestamp).toBeDefined();
      }).pipe(Effect.provide(layer));
    });

    it.effect("result emits a message-free result event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.result({ id: 42 });
        expect(mock.stdout).toEqual([
          '{"type":"result","data":{"id":42},"timestamp":"1970-01-01T00:00:00.000Z"}\n',
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("result dies with a TypeError for an unserializable payload", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        const exit = yield* out.result({ id: 42n }).pipe(Effect.exit);
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
        expect(mock.stdout).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fail emits error event", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_FAIL", message: "boom", suggestion: "try again" });
        expect(mock.stdout).toEqual([
          '{"type":"error","error":{"code":"E_FAIL","message":"boom","suggestion":"try again"},"timestamp":"1970-01-01T00:00:00.000Z"}\n',
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fail merges MachineErrorContext fields at the event top level when provided", () => {
      const mock = mockStdio();
      const layer = Layer.mergeAll(
        streamJsonOutputLayer.pipe(Layer.provide(mock.layer)),
        machineErrorContextLayer,
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        const context = yield* MachineErrorContext;
        yield* context.set({ linked_project: { project_ref: "abc" } });
        yield* out.fail({ code: "E_FAIL", message: "boom" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("error");
        expect(parsed.error).toEqual({ code: "E_FAIL", message: "boom" });
        expect(parsed.linked_project).toEqual({ project_ref: "abc" });
        expect(Object.keys(parsed).sort()).toEqual([
          "error",
          "linked_project",
          "timestamp",
          "type",
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fail leaves the event unchanged when MachineErrorContext isn't provided", () => {
      const mock = mockStdio();
      const layer = streamJsonOutputLayer.pipe(Layer.provide(mock.layer));
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.fail({ code: "E_FAIL", message: "boom" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(Object.keys(parsed).sort()).toEqual(["error", "timestamp", "type"]);
      }).pipe(Effect.provide(layer));
    });

    // `safe_field` proves a non-colliding context field still merges normally.
    it.effect(
      "fail: a MachineErrorContext field named type, error, or timestamp cannot clobber the event",
      () => {
        const mock = mockStdio();
        const layer = Layer.mergeAll(
          streamJsonOutputLayer.pipe(Layer.provide(mock.layer)),
          machineErrorContextLayer,
        );
        return Effect.gen(function* () {
          const out = yield* Output;
          const context = yield* MachineErrorContext;
          yield* context.set({
            type: "hacked",
            error: "hacked",
            timestamp: "hacked",
            safe_field: "ok",
          });
          yield* out.fail({ code: "E_FAIL", message: "boom" });
          const parsed = yield* decodeJson(mock.stdout[0]!);
          expect(parsed.type).toBe("error");
          expect(parsed.error).toEqual({ code: "E_FAIL", message: "boom" });
          expect(typeof parsed.timestamp).toBe("string");
          expect(parsed.timestamp).not.toBe("hacked");
          expect(parsed.safe_field).toBe("ok");
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("command target", () => {
    const localTarget: RenderedTarget = {
      text: "local stack (127.0.0.1:54322)",
      json: { kind: "local", host: "127.0.0.1", port: 54322 },
    };
    const linkedTarget: RenderedTarget = {
      text: "project abcdefghijklmnopqrst",
      json: {
        kind: "linked",
        project_ref: "abcdefghijklmnopqrst",
        environment: "unverified",
      },
    };

    const layerWith = (
      outputLayer: ReturnType<typeof outputLayerFor>,
      mock: ReturnType<typeof mockStdio>,
    ) =>
      Layer.mergeAll(
        commandTargetLayer.pipe(
          Layer.provideMerge(
            outputLayer.pipe(
              Layer.provide(Layer.mergeAll(mock.layer, mockTty({ stdoutIsTty: false }))),
            ),
          ),
        ),
        machineErrorContextLayer,
      );

    it.effect("a json object result gains the announced target", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(localTarget);
        yield* out.result({ rows: 2 });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({ rows: 2, target: localTarget.json });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a json success payload gains the announced target next to its message", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(linkedTarget);
        yield* out.success("Done.", { applied: 1 });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({ applied: 1, message: "Done.", target: linkedTarget.json });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a json array result is written unchanged", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(localTarget);
        yield* out.result([{ id: 1 }]);
        expect(mock.stdout).toEqual(['[{"id":1}]\n']);
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a handler-owned target in the payload is preserved", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(localTarget);
        yield* out.result({ target: "remote", rows: 1 });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({ target: "remote", rows: 1 });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a json result is unchanged when no target was announced", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.result({ rows: 2 });
        expect(mock.stdout).toEqual(['{"rows":2}\n']);
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a json result is unchanged when the cell is not provided", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* out.result({ rows: 2 });
        expect(mock.stdout).toEqual(['{"rows":2}\n']);
      }).pipe(Effect.provide(jsonOutputLayer.pipe(Layer.provide(mock.layer))));
    });

    it.effect("the json error envelope carries the announced target", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(linkedTarget);
        yield* out.fail({ code: "E_TEST", message: "failed" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed).toEqual({
          _tag: "Error",
          error: { code: "E_TEST", message: "failed" },
          target: linkedTarget.json,
        });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("the stream-json result event gains the announced target", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(localTarget);
        yield* out.result({ rows: 2 });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("result");
        expect(parsed.data).toEqual({ rows: 2, target: localTarget.json });
      }).pipe(Effect.provide(layerWith(streamJsonOutputLayer, mock)));
    });

    it.effect("the stream-json error event carries the announced target", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(linkedTarget);
        yield* out.fail({ code: "E_FAIL", message: "boom" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.type).toBe("error");
        expect(parsed.target).toEqual(linkedTarget.json);
      }).pipe(Effect.provide(layerWith(streamJsonOutputLayer, mock)));
    });

    it.effect("announcing writes the banner to stderr in every output format", () =>
      Effect.gen(function* () {
        for (const outputLayer of [jsonOutputLayer, streamJsonOutputLayer, textOutputLayer]) {
          const mock = mockStdio();
          yield* announceTarget(localTarget).pipe(Effect.provide(layerWith(outputLayer, mock)));
          expect(mock.stderr).toEqual(["Target: local stack (127.0.0.1:54322)\n"]);
          expect(mock.stdout).toEqual([]);
        }
      }),
    );

    it.effect("announcing the same target twice prints one banner", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        yield* announceTarget(localTarget);
        yield* announceTarget(localTarget);
        expect(mock.stderr).toEqual(["Target: local stack (127.0.0.1:54322)\n"]);
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("two distinct targets print both banners and the json keeps the first", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        yield* announceTarget(linkedTarget);
        yield* announceTarget(localTarget);
        yield* out.result({ diff: "" });
        expect(mock.stderr).toEqual([
          "Target: project abcdefghijklmnopqrst\n",
          "Target: local stack (127.0.0.1:54322)\n",
        ]);
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.target).toEqual(linkedTarget.json);
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("the cell reports the first announced text, or none before an announcement", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const cell = yield* CommandTarget;
        expect(yield* cell.text).toEqual(Option.none());
        yield* announceTarget(linkedTarget);
        yield* announceTarget(localTarget);
        expect(yield* cell.text).toEqual(Option.some(linkedTarget.text));
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("a local banner carries the hint set before it was announced", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const cell = yield* CommandTarget;
        yield* cell.hintLocal("default; pass --linked for alpha (abcdefghijklmnopqrst)");
        yield* announceTarget(localTarget);
        expect(mock.stderr).toEqual([
          "Target: local stack (127.0.0.1:54322) · default; pass --linked for alpha (abcdefghijklmnopqrst)\n",
        ]);
        expect(yield* cell.json).toEqual(Option.some(localTarget.json));
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("the hint only applies to a local banner", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const cell = yield* CommandTarget;
        yield* cell.hintLocal("default; pass --linked for abcdefghijklmnopqrst");
        yield* announceTarget(linkedTarget);
        expect(mock.stderr).toEqual(["Target: project abcdefghijklmnopqrst\n"]);
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    it.effect("withAnnouncedTarget puts the announced target in front of the payload's own", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const announced = yield* withAnnouncedTarget({ rows: 1 });
        expect(announced).toEqual({ rows: 1 });
        yield* announceTarget(linkedTarget);
        expect(yield* withAnnouncedTarget({ rows: 1 })).toEqual({
          rows: 1,
          target: linkedTarget.json,
        });
        expect(
          yield* withAnnouncedTarget({ rows: 1, target: { environment: "branch", extra: true } }),
        ).toEqual({
          rows: 1,
          target: { ...linkedTarget.json, environment: "branch", extra: true },
        });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });

    describe("next look on a terminal", () => {
      const stderrIsTty = process.stderr.isTTY;
      beforeAll(() => Effect.runPromise(preparePrinter()));
      beforeEach(() => {
        setLook("next");
        process.stderr.isTTY = true;
      });
      afterEach(() => {
        setLook("current");
        process.stderr.isTTY = stderrIsTty;
      });
      const branch = (fields: { project_ref: string; name: string; is_default: boolean }) => ({
        id: "00000000-0000-0000-0000-000000000000",
        parent_project_ref: "abcdefghijklmnopqrst",
        ...fields,
      });
      const targetRow = (
        listAllBranches: () => Effect.Effect<unknown, unknown>,
        target: RenderedTarget = { ...linkedTarget, view: { id: "abcdefghijklmnopqrst" } },
      ) => {
        const mock = mockStdio();
        return announceTarget(target).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerWith(textOutputLayer, mock),
              mockCommandPlatformApiService({ v1: { listAllBranches } }).layer,
            ),
          ),
          Effect.map(() => stripVTControlCharacters(mock.stderr.join("")).trim()),
        );
      };

      it.effect("labels an unverified project production when it is the default branch", () =>
        Effect.gen(function* () {
          const row = yield* targetRow(() =>
            Effect.succeed([
              branch({ project_ref: "abcdefghijklmnopqrst", name: "main", is_default: true }),
              branch({ project_ref: "bbbbbbbbbbbbbbbbbbbb", name: "feature", is_default: false }),
            ]),
          );
          expect(row).toMatch(/^Target\s+abcdefghijklmnopqrst\s+\S Production$/);
        }),
      );

      it.effect("labels a project without branching production", () =>
        Effect.gen(function* () {
          expect(yield* targetRow(() => Effect.succeed([]))).toMatch(/\S Production$/);
        }),
      );

      it.effect("names the branch and labels it preview when the ref is a preview branch", () =>
        Effect.gen(function* () {
          const row = yield* targetRow(
            () =>
              Effect.succeed([
                branch({ project_ref: "abcdefghijklmnopqrst", name: "main", is_default: true }),
                branch({ project_ref: "bbbbbbbbbbbbbbbbbbbb", name: "feature", is_default: false }),
              ]),
            {
              text: "project bbbbbbbbbbbbbbbbbbbb",
              view: { id: "bbbbbbbbbbbbbbbbbbbb" },
              json: {
                kind: "linked",
                project_ref: "bbbbbbbbbbbbbbbbbbbb",
                environment: "unverified",
              },
            },
          );
          expect(row).toMatch(/^Target\s+abcdefghijklmnopqrst\s+branch feature\s+\S Preview$/);
        }),
      );

      it.effect("shows the bare ref when the branches cannot be listed", () =>
        Effect.gen(function* () {
          const row = yield* targetRow(() => Effect.fail("unavailable"));
          expect(row).toMatch(/^Target\s+abcdefghijklmnopqrst$/);
        }),
      );
    });

    it.effect("an error context target set before the announcement is kept", () => {
      const mock = mockStdio();
      return Effect.gen(function* () {
        const out = yield* Output;
        const context = yield* MachineErrorContext;
        yield* context.set({ target: { project_ref: "own" } });
        yield* announceTarget(localTarget);
        yield* out.fail({ code: "E_TEST", message: "failed" });
        const parsed = yield* decodeJson(mock.stdout[0]!);
        expect(parsed.target).toEqual({ project_ref: "own" });
      }).pipe(Effect.provide(layerWith(jsonOutputLayer, mock)));
    });
  });

  describe("layerFor", () => {
    it.effect("returns text layer for 'text'", () => {
      const mock = mockStdio();
      const layer = outputLayerFor("text").pipe(
        Layer.provide(Layer.mergeAll(mock.layer, mockTty({ stdoutIsTty: true }))),
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        expect(out.format).toBe("text");
      }).pipe(Effect.provide(layer));
    });

    it.effect("returns json layer for 'json'", () => {
      const mock = mockStdio();
      const layer = outputLayerFor("json").pipe(
        Layer.provide(Layer.mergeAll(mock.layer, mockTty({ stdoutIsTty: false }))),
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        expect(out.format).toBe("json");
      }).pipe(Effect.provide(layer));
    });

    it.effect("returns stream-json layer for 'stream-json'", () => {
      const mock = mockStdio();
      const layer = outputLayerFor("stream-json").pipe(
        Layer.provide(Layer.mergeAll(mock.layer, mockTty({ stdoutIsTty: false }))),
      );
      return Effect.gen(function* () {
        const out = yield* Output;
        expect(out.format).toBe("stream-json");
      }).pipe(Effect.provide(layer));
    });
  });
});
