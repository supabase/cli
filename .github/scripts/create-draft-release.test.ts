import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Reply {
  readonly code: number;
  readonly stderr?: string;
}

const found: Reply = { code: 0 };
const notFound: Reply = { code: 1, stderr: "release not found" };
const serverError: Reply = {
  code: 1,
  stderr: "HTTP 502: Bad Gateway (https://api.github.com/repos/supabase/cli/releases)",
};

// Puts a fake `gh` on PATH that answers each call with the next scripted reply and logs its args.
function fakeGh(replies: readonly Reply[]): { path: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "create-draft-release-test-"));
  dirs.push(dir);
  const log = join(dir, "calls");
  writeFileSync(log, "");
  const script = join(dir, "gh");
  writeFileSync(
    script,
    `#!${process.execPath}
const fs = require("node:fs");
const replies = ${JSON.stringify(replies)};
const calls = fs.readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean);
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const reply = replies[calls.length] ?? { code: 99, stderr: "unexpected call" };
if (reply.stderr) console.error(reply.stderr);
process.exit(reply.code);
`,
  );
  chmodSync(script, 0o755);
  return {
    path: `${dir}${delimiter}${process.env.PATH}`,
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

async function run(
  replies: readonly Reply[],
  args: readonly string[] = [],
): Promise<{ code: number; stderr: string; calls: string[] }> {
  const gh = fakeGh(replies);
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "create-draft-release.ts"),
      "--tag",
      "v1.2.3",
      "--delay",
      "0",
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: gh.path } },
  );
  const stderr = await new Response(child.stderr).text();
  return { code: await child.exited, stderr, calls: gh.calls() };
}

const VIEW = "release view v1.2.3";
const CREATE = "release create v1.2.3 --draft --verify-tag --title v1.2.3";

describe("create-draft-release.ts", () => {
  test("skips the create when the release already exists", async () => {
    const result = await run([found]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([VIEW]);
  });

  test("creates a prerelease draft after a lookup answers not found", async () => {
    const result = await run([notFound, { code: 0 }], ["--prerelease"]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([VIEW, `${CREATE} --prerelease`]);
  });

  test("looks the release up again after a 5xx create and keeps the one GitHub made", async () => {
    const result = await run([notFound, serverError, found]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([VIEW, CREATE, VIEW]);
    expect(result.stderr).toContain("::warning::creating release v1.2.3");
  });

  test("retries a 5xx lookup before creating", async () => {
    const result = await run([serverError, notFound, { code: 0 }]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([VIEW, VIEW, CREATE]);
  });

  test("treats a 5xx lookup that mentions a missing release as unresolved", async () => {
    const result = await run([{ code: 1, stderr: "HTTP 503: release not found" }, found]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([VIEW, VIEW]);
  });

  test("rejects a flag-shaped tag and a non-finite delay", async () => {
    expect((await run([], ["--tag", "--prerelease"])).code).toBe(2);
    expect((await run([], ["--delay", "Infinity"])).code).toBe(2);
    expect((await run([], ["--delay", ""])).code).toBe(2);
  });

  test("fails at once on a create error that is not a 5xx", async () => {
    const result = await run([notFound, { code: 1, stderr: "HTTP 422: Validation Failed" }]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([VIEW, CREATE]);
    expect(result.stderr).toContain("::error::gh release create v1.2.3 failed");
  });

  test("fails at once on a lookup error that is not a 5xx", async () => {
    const result = await run([{ code: 4, stderr: "HTTP 401: Bad credentials" }]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([VIEW]);
  });

  test("checks once more after the last try, then fails", async () => {
    const result = await run([
      notFound,
      serverError,
      notFound,
      serverError,
      notFound,
      serverError,
      notFound,
      serverError,
      notFound,
    ]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([VIEW, CREATE, VIEW, CREATE, VIEW, CREATE, VIEW, CREATE, VIEW]);
    expect(result.stderr).toContain("::error::could not create release v1.2.3 after 4 attempts.");
  });
});
