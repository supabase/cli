// Runs a command again when it fails. CI wraps network steps with it (dependency installs, image
// pulls) that hit transient registry errors. It runs before `pnpm install`, so it uses Bun only.
//
//   bun .github/scripts/retry.ts [--attempts N] [--delay SECONDS] [--fail-fast REGEX] -- command [args...]
//
// After failed try n it waits n × delay seconds. Output matching --fail-fast means the failure
// repeats on every try, so it stops there. It exits with the last try's exit code.

import { once } from "node:events";
import { constants } from "node:os";

export interface RetryOptions {
  readonly attempts: number;
  readonly delaySeconds: number;
  readonly failFast: RegExp | undefined;
  readonly command: readonly string[];
}

// Bounds that keep a misconfigured call from outliving the CI job's own timeout.
const MAX_ATTEMPTS = 10;
const MAX_TOTAL_WAIT_SECONDS = 30 * 60;

const USAGE =
  "usage: retry.ts [--attempts N] [--delay SECONDS] [--fail-fast REGEX] -- command [args...]";

export function parseRetryArgs(argv: readonly string[]): RetryOptions {
  // Bun drops a `--` that directly follows the script path, so a call without flags arrives as
  // the bare command. Anything not dash-prefixed is where the command begins; a mistyped flag
  // such as `-attempts` still gets the usage error.
  const bare = argv[0] !== undefined && argv[0] !== "" && !argv[0].startsWith("-");
  const separator = bare ? -1 : argv.indexOf("--");
  if (
    !bare &&
    (separator === -1 || argv[separator + 1] === undefined || argv[separator + 1] === "")
  )
    throw new Error(USAGE);
  const flags = bare ? [] : argv.slice(0, separator);
  let attempts = 3;
  let delaySeconds = 15;
  let failFast: RegExp | undefined;
  for (let index = 0; index < flags.length; index += 2) {
    const value = flags[index + 1];
    if (value === undefined) throw new Error(USAGE);
    switch (flags[index]) {
      case "--attempts":
        attempts = Number(value);
        break;
      case "--delay":
        delaySeconds = Number(value);
        break;
      case "--fail-fast":
        failFast = new RegExp(value, "u");
        break;
      default:
        throw new Error(USAGE);
    }
  }
  // Waits grow linearly, so all of them together take delay × (1 + … + attempts - 1) seconds.
  const totalWaitSeconds = (delaySeconds * attempts * (attempts - 1)) / 2;
  const valid =
    Number.isInteger(attempts) &&
    attempts >= 1 &&
    attempts <= MAX_ATTEMPTS &&
    Number.isFinite(delaySeconds) &&
    delaySeconds >= 0 &&
    totalWaitSeconds <= MAX_TOTAL_WAIT_SECONDS;
  if (!valid) throw new Error(USAGE);
  return { attempts, delaySeconds, failFast, command: argv.slice(separator + 1) };
}

// Forwards a stream to the CI log and returns its full text. Each stream is kept apart so a
// fail-fast match never straddles interleaved stdout and stderr chunks.
async function tee(stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (!sink.write(chunk)) await once(sink, "drain");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function exitStatus(child: Bun.Subprocess): number {
  if (child.exitCode !== null) return child.exitCode;
  // A shell reports a command killed by a signal as 128 plus the signal number.
  const { signalCode } = child;
  if (signalCode === null) return 1;
  return 128 + (typeof signalCode === "number" ? signalCode : constants.signals[signalCode]);
}

async function runOnce(options: RetryOptions): Promise<{ code: number; outputs: string[] }> {
  const [name = "", ...args] = options.command;
  // Bun.which applies PATHEXT, so `pnpm` resolves to pnpm.exe on Windows runners.
  const executable = Bun.which(name) ?? name;
  // Output is only captured when --fail-fast needs to read it; otherwise the command keeps the TTY.
  const io = options.failFast === undefined ? "inherit" : "pipe";
  const child = Bun.spawn([executable, ...args], { stdin: "inherit", stdout: io, stderr: io });
  const outputs =
    child.stdout instanceof ReadableStream && child.stderr instanceof ReadableStream
      ? await Promise.all([tee(child.stdout, process.stdout), tee(child.stderr, process.stderr)])
      : [];
  await child.exited;
  return { code: exitStatus(child), outputs };
}

export async function retry(options: RetryOptions): Promise<number> {
  const label = options.command.join(" ");
  for (let attempt = 1; ; attempt += 1) {
    const { code, outputs } = await runOnce(options);
    if (code === 0) return 0;
    if (outputs.some((output) => options.failFast?.test(output))) {
      console.error(`retry: "${label}" failed with a non-transient error; not retrying.`);
      return code;
    }
    if (attempt === options.attempts) return code;
    const waitSeconds = attempt * options.delaySeconds;
    // A warning annotation keeps each recovered flake visible in the run summary.
    console.error(
      `::warning::retry: "${label}" failed (exit ${code}) on try ${attempt} of ${options.attempts}; retrying in ${waitSeconds}s.`,
    );
    await Bun.sleep(waitSeconds * 1000);
  }
}

if (import.meta.main) {
  let options: RetryOptions;
  try {
    options = parseRetryArgs(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  // exitCode instead of exit() lets output still queued for the CI log finish writing.
  process.exitCode = await retry(options);
}
