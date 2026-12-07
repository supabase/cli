// Runs a command again when it fails. CI wraps network steps with it (dependency installs, image
// pulls) that hit transient registry errors. It runs before `pnpm install`, so it uses Bun only.
//
//   bun .github/scripts/retry.ts [--attempts N] [--delay SECONDS] [--fail-fast REGEX] -- command [args...]
//
// After failed try n it waits n × delay seconds. Output matching --fail-fast means the failure
// repeats on every try, so it stops there. It exits with the last try's exit code.

export interface RetryOptions {
  readonly attempts: number;
  readonly delaySeconds: number;
  readonly failFast: RegExp | undefined;
  readonly command: readonly string[];
}

const USAGE =
  "usage: retry.ts [--attempts N] [--delay SECONDS] [--fail-fast REGEX] -- command [args...]";

export function parseRetryArgs(argv: readonly string[]): RetryOptions {
  const separator = argv.indexOf("--");
  if (separator === -1 || separator === argv.length - 1) throw new Error(USAGE);
  const flags = argv.slice(0, separator);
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
  if (!Number.isInteger(attempts) || attempts < 1 || !(delaySeconds >= 0)) throw new Error(USAGE);
  return { attempts, delaySeconds, failFast, command: argv.slice(separator + 1) };
}

async function tee(
  stream: ReadableStream<Uint8Array>,
  sink: NodeJS.WriteStream,
  seen: string[],
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    sink.write(chunk);
    seen.push(decoder.decode(chunk, { stream: true }));
  }
}

async function runOnce(options: RetryOptions): Promise<{ code: number; output: string }> {
  const [name = "", ...args] = options.command;
  // Bun.which applies PATHEXT, so `pnpm` resolves to pnpm.exe on Windows runners.
  const executable = Bun.which(name) ?? name;
  // Output is only captured when --fail-fast needs to read it; otherwise the command keeps the TTY.
  const io = options.failFast === undefined ? "inherit" : "pipe";
  const child = Bun.spawn([executable, ...args], { stdin: "inherit", stdout: io, stderr: io });
  const seen: string[] = [];
  if (child.stdout instanceof ReadableStream && child.stderr instanceof ReadableStream) {
    await Promise.all([
      tee(child.stdout, process.stdout, seen),
      tee(child.stderr, process.stderr, seen),
    ]);
  }
  await child.exited;
  return { code: child.exitCode ?? 1, output: seen.join("") };
}

export async function retry(options: RetryOptions): Promise<number> {
  const label = options.command.join(" ");
  for (let attempt = 1; ; attempt += 1) {
    const { code, output } = await runOnce(options);
    if (code === 0) return 0;
    if (options.failFast?.test(output)) {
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
  process.exit(await retry(options));
}
