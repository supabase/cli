import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A fake command that counts its runs in a file, prints a message, and fails until run `passOn`.
function flakyCommand(
  passOn: number,
  message: string,
  failCode = 1,
): { argv: string[]; runs: () => number } {
  const dir = mkdtempSync(join(tmpdir(), "retry-test-"));
  dirs.push(dir);
  const counter = join(dir, "runs");
  const code = `
    const fs = require("node:fs");
    const runs = (fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : 0) + 1;
    fs.writeFileSync(${JSON.stringify(counter)}, String(runs));
    console.error(${JSON.stringify(message)});
    process.exit(runs >= ${passOn} ? 0 : ${failCode});
  `;
  return {
    argv: [process.execPath, "-e", code],
    runs: () => Number(readFileSync(counter, "utf8")),
  };
}

async function runRetry(args: string[]): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "retry.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  return { code: await child.exited, stderr };
}

describe("retry.ts", () => {
  test("re-runs a command that fails once and streams its output", async () => {
    const command = flakyCommand(2, "registry said 503");
    const result = await runRetry(["--delay", "0", "--", ...command.argv]);
    expect(result.code).toBe(0);
    expect(command.runs()).toBe(2);
    expect(result.stderr).toContain("registry said 503");
    expect(result.stderr).toContain("::warning::retry:");
  });

  // The image-pull step calls it with no flags, where Bun swallows the `--` itself.
  test("runs a command given after a bare `--`", async () => {
    const command = flakyCommand(1, "pulled");
    const result = await runRetry(["--", ...command.argv]);
    expect(result.code).toBe(0);
    expect(command.runs()).toBe(1);
  });

  test("gives up after the last try with the command's exit code", async () => {
    const command = flakyCommand(99, "still down", 7);
    const result = await runRetry(["--attempts", "3", "--delay", "0", "--", ...command.argv]);
    expect(result.code).toBe(7);
    expect(command.runs()).toBe(3);
  });

  test("stops at once when the output matches --fail-fast", async () => {
    const command = flakyCommand(99, "ERR_PNPM_OUTDATED_LOCKFILE cannot install");
    const result = await runRetry([
      "--delay",
      "0",
      "--fail-fast",
      "ERR_PNPM_OUTDATED_LOCKFILE",
      "--",
      ...command.argv,
    ]);
    expect(result.code).toBe(1);
    expect(command.runs()).toBe(1);
    expect(result.stderr).toContain("ERR_PNPM_OUTDATED_LOCKFILE cannot install");
  });

  // Windows has no POSIX signals, so a self-sent SIGTERM is not reported as one there.
  test.skipIf(process.platform === "win32")(
    "returns a shell-style status for a command killed by a signal",
    async () => {
      const kill = [process.execPath, "-e", 'process.kill(process.pid, "SIGTERM")'];
      const result = await runRetry(["--attempts", "1", "--", ...kill]);
      expect(result.code).toBe(143);
    },
  );

  test("rejects a call without a command or with unbounded settings", async () => {
    for (const args of [
      ["--attempts", "3"],
      ["", "true"],
      ["--", ""],
      ["-attempts", "3", "--", "true"],
      ["--attempts", "Infinity", "--", "true"],
      ["--delay", "Infinity", "--", "true"],
      ["--attempts", "11", "--delay", "0", "--", "true"],
      ["--attempts", "10", "--delay", "60", "--", "true"],
    ]) {
      const result = await runRetry(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr).toContain("usage:");
    }
  });
});
