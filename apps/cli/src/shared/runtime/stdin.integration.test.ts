import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Duration, Effect, Fiber, Layer, Option, Queue, Ref, Stream } from "effect";
import { systemError, type PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import { mockTty } from "../../../tests/helpers/mocks.ts";
import { withoutBunNodeShim } from "../../../tests/helpers/node-path.ts";
import { Stdin } from "./stdin.service.ts";
import { stdinLayerFrom } from "./stdin.layer.ts";

const enc = (s: string) => new TextEncoder().encode(s);

// Exercises the real `stdinLayer` over a controllable byte stream (not the
// array-indexing `mockStdin` double) so stdin can be driven with deliberate chunking/delays.
const withStdin = (stdin: Stream.Stream<Uint8Array, PlatformError>, stdinIsTty = false) =>
  stdinLayerFrom(stdin).pipe(Layer.provide(mockTty({ stdinIsTty, stdoutIsTty: false })));

describe("stdinLayer", () => {
  it.effect("dispenses successive lines across calls, buffering multi-line chunks", () => {
    // Two chunks; the second carries two lines to prove buffering across calls.
    const layer = withStdin(Stream.fromIterable([enc("a\n"), enc("b\nc\n")]));
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("a"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("b"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("c"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepts CRLF and bare CR line endings and a final line without one", () => {
    // Answers piped from Windows tooling (`\r\n`) or an old Mac convention (`\r`), plus
    // `printf y` with no trailing newline, all read as whole lines before EOF.
    const layer = withStdin(Stream.fromIterable([enc("a\r\nb\rc")]));
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("a"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("b"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("c"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("preserves interior blank lines so answers stay aligned", () => {
    // A caller piping "\ny\n" must see the blank line first, then "y" — not "y" first.
    const layer = withStdin(Stream.fromIterable([enc("\ny\n")]));
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some(""));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("y"));
    }).pipe(Effect.provide(layer));
  });

  it.effect("times out to None when no line arrives within the window", () => {
    const layer = withStdin(Stream.never);
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      const reading = yield* Effect.forkChild(stdin.readLine(100));
      yield* TestClock.adjust(Duration.millis(100));
      expect(yield* Fiber.join(reading)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits for a non-blocking pipe that has nothing to read yet", () =>
    Effect.gen(function* () {
      // A non-blocking fd 0 with nothing to read fails with `WouldBlock` (how
      // the layer reports `EAGAIN`) — "nothing yet", not EOF.
      let attempts = 0;
      const layer = withStdin(
        Stream.suspend(() => {
          attempts += 1;
          return attempts < 3
            ? Stream.fail(systemError({ module: "Stdin", method: "read", _tag: "WouldBlock" }))
            : Stream.make(enc("y\n"));
        }),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        const reading = yield* Effect.forkChild(stdin.readLine(10_000));
        yield* TestClock.adjust(Duration.millis(10));
        yield* TestClock.adjust(Duration.millis(10));
        expect(yield* Fiber.join(reading)).toStrictEqual(Option.some("y"));
        expect(attempts).toBe(3);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps waiting on a non-blocking pipe across a prompt that gave up", () =>
    Effect.gen(function* () {
      // A timed-out prompt must not leave the reader stuck on the failed read;
      // the next prompt resumes waiting and sees the answer once it lands.
      const ready = yield* Ref.make(false);
      const layer = withStdin(
        Stream.unwrap(
          Ref.get(ready).pipe(
            Effect.map((isReady) =>
              isReady
                ? Stream.make(enc("y\n"))
                : Stream.fail(systemError({ module: "Stdin", method: "read", _tag: "WouldBlock" })),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        const gaveUp = yield* Effect.forkChild(stdin.readLine(100));
        yield* TestClock.adjust(Duration.millis(100));
        expect(yield* Fiber.join(gaveUp)).toStrictEqual(Option.none());
        yield* Ref.set(ready, true);
        const answered = yield* Effect.forkChild(stdin.readLine(10_000));
        yield* TestClock.adjust(Duration.millis(10));
        expect(yield* Fiber.join(answered)).toStrictEqual(Option.some("y"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("collects a pipe across a non-blocking read that had nothing yet", () =>
    Effect.gen(function* () {
      // `readPipedText` waits out a non-blocking fd 0 the same way readLine does,
      // and a fresh reader continues where the last one stopped.
      let attempts = 0;
      const layer = withStdin(
        Stream.suspend(() => {
          attempts += 1;
          return attempts === 1
            ? Stream.concat(
                Stream.make(enc("ab")),
                Stream.fail(systemError({ module: "Stdin", method: "read", _tag: "WouldBlock" })),
              )
            : Stream.make(enc("cd"));
        }),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        const collected = yield* Effect.forkChild(stdin.readPipedText);
        yield* TestClock.adjust(Duration.millis(10));
        expect(yield* Fiber.join(collected)).toStrictEqual(Option.some("abcd"));
        expect(attempts).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps reading after a prompt times out, finishing the line it was waiting on", () =>
    Effect.gen(function* () {
      // A slow producer: the first prompt times out mid-line; the bytes that
      // complete it must still reach the next prompt.
      const queue = yield* Queue.unbounded<Uint8Array>();
      const layer = withStdin(Stream.fromQueue(queue));
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        yield* Queue.offer(queue, enc("ab"));
        const reading = yield* Effect.forkChild(stdin.readLine(100));
        yield* TestClock.adjust(Duration.millis(100));
        expect(yield* Fiber.join(reading)).toStrictEqual(Option.none());
        yield* Queue.offer(queue, enc("c\nd\n"));
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("abc"));
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("d"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("lets one prompt at a time pull from the pipe", () =>
    Effect.gen(function* () {
      // Two prompts wait at once; the second must get the value held back from
      // the first prompt's chunk, not pull (and skip) a chunk of its own.
      let pulls = 0;
      const layer = withStdin(
        Stream.fromEffectRepeat(
          Effect.suspend(() => {
            pulls += 1;
            return Effect.yieldNow.pipe(Effect.as(enc(`${2 * pulls - 1}\n${2 * pulls}\n`)));
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        const answers = yield* Effect.all([stdin.readLine(10_000), stdin.readLine(10_000)], {
          concurrency: "unbounded",
        });
        expect(answers.map(Option.getOrThrow).sort()).toStrictEqual(["1", "2"]);
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("3"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads a pipe only while a prompt is waiting", () =>
    Effect.gen(function* () {
      // Nothing is pulled before the first prompt or between prompts; the
      // producer is counted per chunk to prove that.
      const pulled = yield* Ref.make(0);
      const layer = withStdin(
        Stream.fromEffectRepeat(
          Ref.updateAndGet(pulled, (n) => n + 1).pipe(Effect.map((n) => enc(`line-${n}\n`))),
        ),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        expect(yield* Ref.get(pulled)).toBe(0);
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("line-1"));
        expect(yield* Ref.get(pulled)).toBe(1);
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("line-2"));
        expect(yield* Ref.get(pulled)).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("answers every prompt in order when a producer floods the pipe", () => {
    // 10,000 lines total well over the 64 KiB pending-line bound, so that
    // bound must reset at each line break, not accumulate across lines.
    const flood = Array.from({ length: 10_000 }, (_, index) => enc(`line-${index}\n`));
    const layer = withStdin(Stream.fromIterable(flood).pipe(Stream.concat(Stream.never)));
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      for (let index = 0; index < 10_000; index++) {
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some(`line-${index}`));
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives up on a line that never ends instead of buffering it", () =>
    Effect.gen(function* () {
      // A newline-less producer (`yes | tr -d '\n'`), counted per 16 KiB chunk:
      // the reader stops pulling once the pending line exceeds its 64 KiB
      // bound (at the fifth chunk).
      const pulled = yield* Ref.make(0);
      const chunk = enc("y".repeat(16 * 1024));
      const layer = withStdin(
        Stream.fromEffectRepeat(Ref.update(pulled, (n) => n + 1).pipe(Effect.as(chunk))),
      );
      yield* Effect.gen(function* () {
        const stdin = yield* Stdin;
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
        expect(yield* Ref.get(pulled)).toBe(5);
        expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
        expect(yield* Ref.get(pulled)).toBe(5);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("answers the lines ahead of a runaway tail that shares their chunk", () => {
    // The answer and the start of an unterminated blob can land in one pull;
    // the answer still delivers, then the blob trips the bound so the "n"
    // behind it is never read.
    const layer = withStdin(
      Stream.fromArray([enc("y\n"), enc("z".repeat(64 * 1024 + 1))]).pipe(
        Stream.concat(Stream.make(enc("n\n"))),
      ),
    );
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("y"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("dispenses successive lines on a TTY, which is read only when prompted", () => {
    const layer = withStdin(Stream.fromIterable([enc("a\n"), enc("b\nc\n")]), true);
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("a"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("b"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.some("c"));
      expect(yield* stdin.readLine(10_000)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("times out to None on a TTY when the user does not answer in time", () => {
    const layer = withStdin(Stream.never, true);
    return Effect.gen(function* () {
      const stdin = yield* Stdin;
      const reading = yield* Effect.forkChild(stdin.readLine(100));
      yield* TestClock.adjust(Duration.millis(100));
      expect(yield* Fiber.join(reading)).toStrictEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });
});

const killOnTimeout =
  (child: ChildProcessSpawner.ChildProcessHandle, stderr: Fiber.Fiber<string, PlatformError>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.timeout("20 seconds"),
      Effect.catchTag("TimeoutError", () =>
        child.kill().pipe(
          Effect.andThen(Fiber.join(stderr)),
          Effect.flatMap((text) => Effect.die(new Error(`child timed out: ${text}`))),
        ),
      ),
    );

// The fixtures need a POSIX shell and `fcntl` to make fd 0 non-blocking.
describe.skipIf(process.platform === "win32")("stdinLayer over fd 0", () => {
  it.live.each(["bun", "node"] as const)(
    "waits out a non-blocking fd 0 until the answer lands (%s)",
    (runtime) =>
      Effect.gen(function* () {
        // perl flips `O_NONBLOCK` on stdin (Bun cannot) and execs into the reader
        // so fd 0 stays non-blocking. The first prompt must run its window out to
        // None rather than treat the empty read as a dead descriptor; the second
        // reads the answer once that window closes.
        const executable =
          runtime === "bun"
            ? Bun.which("bun")
            : Bun.which("node", { PATH: withoutBunNodeShim(process.env["PATH"] ?? "") });
        const perl = Bun.which("perl");
        if (!executable || !perl) {
          return yield* Effect.die(new Error(`${runtime} and perl executables not found`));
        }
        const here = (file: string) =>
          JSON.stringify(fileURLToPath(new URL(file, import.meta.url)));
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            perl,
            [
              "-e",
              `use Fcntl;
         fcntl(STDIN, F_SETFL, O_NONBLOCK) or die "fcntl: $!";
         print STDERR ((fcntl(STDIN, F_GETFL, 0) & O_NONBLOCK) ? "nonblock\\n" : "block\\n");
         exec @ARGV or die "exec: $!";`,
              executable,
              ...(runtime === "node"
                ? ["--conditions=@supabase/source", "--input-type=module"]
                : []),
              "-e",
              `import { Effect, Layer, Option } from "effect";
         import { Stdin } from ${here("./stdin.service.ts")};
         import { stdinLayer } from ${here("./stdin.layer.ts")};
         import { ttyLayer } from ${here("./tty.layer.ts")};
         const program = Effect.gen(function* () {
           const stdin = yield* Stdin;
           console.log(Option.getOrElse(yield* stdin.readLine(300), () => "<none>"));
           console.log(Option.getOrElse(yield* stdin.readLine(5_000), () => "<none>"));
         });
         Effect.runPromise(program.pipe(Effect.provide(stdinLayer.pipe(Layer.provide(ttyLayer))))).then(
           () => process.exit(0),
         );`,
            ],
            {
              cwd: import.meta.dirname,
              stdin: Stream.fromQueue(input),
              stdout: "pipe",
              stderr: "pipe",
            },
          ),
        );
        const lines = yield* Stream.toQueue(Stream.splitLines(Stream.decodeText(child.stdout)), {
          capacity: "unbounded",
        });
        const stderrFiber = yield* Effect.forkChild(
          Stream.mkString(Stream.decodeText(child.stderr)),
        );
        const nextLine = Queue.take(lines).pipe(
          Effect.catchTag("Done", () =>
            Fiber.join(stderrFiber).pipe(
              Effect.flatMap((stderr) => Effect.die(new Error(`child exited early: ${stderr}`))),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          expect(yield* nextLine).toBe("<none>");
          yield* Queue.offer(input, enc("y\n"));
          expect(yield* nextLine).toBe("y");
          yield* Queue.end(input);
          const [exitCode, stderr] = yield* Effect.all([child.exitCode, Fiber.join(stderrFiber)], {
            concurrency: "unbounded",
          });
          expect(exitCode, stderr).toBe(0);
          expect(stderr).toContain("nonblock");
        }).pipe(killOnTimeout(child, stderrFiber));
      }).pipe(
        // A failed assertion must not leave the child waiting on its second prompt.
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
    30_000,
  );

  it.live(
    "outlives a read still in flight after the consumer stopped (node)",
    () =>
      Effect.gen(function* () {
        // Node keeps reading ahead after the consumer took its first chunk; on the non-blocking fd
        // that read fails EAGAIN, often after the stream's listeners were removed.
        const node = Bun.which("node", { PATH: withoutBunNodeShim(process.env["PATH"] ?? "") });
        const perl = Bun.which("perl");
        if (!node || !perl) {
          return yield* Effect.die(new Error("node and perl executables not found"));
        }
        const here = (file: string) =>
          JSON.stringify(fileURLToPath(new URL(file, import.meta.url)));
        const script = `import { Effect, Layer, Stream } from "effect";
         import { Stdin } from ${here("./stdin.service.ts")};
         import { stdinLayer } from ${here("./stdin.layer.ts")};
         import { ttyLayer } from ${here("./tty.layer.ts")};
         const program = Effect.gen(function* () {
           const stdin = yield* Stdin;
           yield* stdin.pipedBytesStream.pipe(Stream.take(1), Stream.runDrain);
           yield* Effect.sleep("1 second");
           console.log("done");
         });
         Effect.runPromise(program.pipe(Effect.provide(stdinLayer.pipe(Layer.provide(ttyLayer))))).then(
           () => process.exit(0),
         );`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const output = yield* spawner.string(
          ChildProcess.make(
            "sh",
            [
              "-c",
              // The producer holds the pipe open until the reader is done, so no EOF ends the read early.
              `d=$(mktemp -d)
              "$0" -e '$|=1; print "x" x 100; select(undef, undef, undef, 0.05) until -e $ARGV[0]' "$d/done" |
                { "$0" -e 'use Fcntl; fcntl(STDIN, F_SETFL, O_NONBLOCK) or die; exec @ARGV' "$@"; echo "exit $?"; : > "$d/done"; }
              rm -r "$d"`,
              perl,
              node,
              "--conditions=@supabase/source",
              "--input-type=module",
              "-e",
              script,
            ],
            { cwd: import.meta.dirname, stderr: "pipe" },
          ),
          { includeStderr: true },
        );
        expect(output.trim().split("\n").slice(-2)).toStrictEqual(["done", "exit 0"]);
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.live(
    "answers prompts from a flooded pipe and leaves the rest for a child inheriting fd 0",
    () =>
      Effect.gen(function* () {
        // 2 MiB of lines piped in; three prompts take the first three, then a
        // child inheriting fd 0 counts what's left. A reader that fully drained
        // stdin would leave it nothing.
        const bun = Bun.which("bun");
        if (!bun) {
          return yield* Effect.die(new Error("Bun executable not found"));
        }
        const here = (file: string) =>
          JSON.stringify(fileURLToPath(new URL(file, import.meta.url)));
        const payload = enc(
          Array.from({ length: 200_000 }, (_, index) => `line-${index}\n`).join(""),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            bun,
            [
              "-e",
              `import { Effect, Layer, Option } from "effect";
         import { Stdin } from ${here("./stdin.service.ts")};
         import { stdinLayer } from ${here("./stdin.layer.ts")};
         import { ttyLayer } from ${here("./tty.layer.ts")};
         const program = Effect.gen(function* () {
           const stdin = yield* Stdin;
           const answers = [];
           for (let index = 0; index < 3; index++) {
             answers.push(Option.getOrElse(yield* stdin.readLine(5_000), () => "<none>"));
           }
           console.log(answers.join(" "));
           const rest = Bun.spawn(
             [process.execPath, "-e", "let n = 0; for await (const c of Bun.stdin.stream()) n += c.length; console.log(n);"],
             { stdin: "inherit", stdout: "pipe" },
           );
           console.log(yield* Effect.promise(() => new Response(rest.stdout).text()));
         });
         Effect.runPromise(program.pipe(Effect.provide(stdinLayer.pipe(Layer.provide(ttyLayer))))).then(
           () => process.exit(0),
         );`,
            ],
            {
              cwd: import.meta.dirname,
              stdin: Stream.make(payload),
              stdout: "pipe",
              stderr: "pipe",
            },
          ),
        );
        const stderrFiber = yield* Effect.forkChild(
          Stream.mkString(Stream.decodeText(child.stderr)),
        );
        // Prompts give up after 3 x 5 s; a child that hangs anyway is killed at 20 s, ahead of
        // vitest's 30 s guard, so the failure still carries its stderr.
        const [exitCode, stdout, stderr] = yield* Effect.all(
          [
            child.exitCode,
            Stream.mkString(Stream.decodeText(child.stdout)),
            Fiber.join(stderrFiber),
          ],
          { concurrency: "unbounded" },
        ).pipe(killOnTimeout(child, stderrFiber));
        expect(exitCode, stderr).toBe(0);
        const [answers, left] = stdout.trim().split("\n");
        expect(answers).toBe("line-0 line-1 line-2");
        expect(payload.length - Number(left)).toBeLessThanOrEqual(256 * 1024);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  );
});
