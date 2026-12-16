/* oxlint-disable effecttsgo/global-console, effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/process-env -- standalone Bun dev script for the output parity check, not CLI runtime code */
/* Checks that the current terminal look prints what a released CLI prints. Builds <ref> in a
   temporary worktree, runs every replay scenario and every --help page against both builds (piped
   and on a pseudo-terminal), and fails on any difference after masking values that change on every
   run. Run `pnpm exec turbo run supabase#build` first.
   Usage: bun scripts/output-parity.ts <ref>    e.g. bun scripts/output-parity.ts v2.122.0 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ref = process.argv[2];
if (ref === undefined) {
  console.error("Usage: bun scripts/output-parity.ts <ref>");
  process.exit(2);
}

const e2eDir = resolve(import.meta.dir, "..");
const repoRoot = resolve(e2eDir, "../..");
const currentDist = join(repoRoot, "apps/cli/dist");
const work = mkdtempSync(join(tmpdir(), "output-parity-"));

const run = (cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: "inherit",
  });
  return result.status ?? 1;
};

/** Builds `ref` and returns its dist folder. */
const buildBase = (): string => {
  const tree = join(work, "base");
  if (run("git", ["worktree", "add", "--detach", tree, ref], { cwd: repoRoot }) !== 0) {
    throw new Error(`could not check out ${ref}`);
  }
  if (run("pnpm", ["install", "--frozen-lockfile"], { cwd: tree }) !== 0) {
    throw new Error("pnpm install failed");
  }
  if (run("pnpm", ["exec", "turbo", "run", "supabase#build"], { cwd: tree }) !== 0) {
    throw new Error("build failed");
  }
  return join(tree, "apps/cli/dist");
};

/** Runs the replay suite against `dist`, writing one record per scenario into `out`. */
const capture = (dist: string, out: string) => {
  // Failing tests still write their records; the comparison is what decides the result.
  run("pnpm", ["run", "test:e2e:run"], {
    cwd: e2eDir,
    env: { CLI_E2E_DIST_DIR: dist, CLI_GALLERY_DIR: out, E2E_CONCURRENCY: "6" },
  });
};

/** Every command's --help page, walked from the root. */
const helpPages = (dist: string): Record<string, string> => {
  const env = { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", NO_COLOR: "1" };
  const help = (path: string[]) =>
    spawnSync(join(dist, "supabase"), [...path, "--help", "--agent=no"], { encoding: "utf8", env })
      .stdout;
  const subcommands = (text: string) => {
    const section = /COMMANDS\n([\s\S]*?)(\n\n[A-Z]|$)/i.exec(text);
    if (!section) return [];
    return section[1]!
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0]!)
      .filter((word) => /^[a-z][\w-]*$/.test(word));
  };
  const pages: Record<string, string> = {};
  const walk = (path: string[]) => {
    const text = help(path);
    pages[path.join(" ") || "(root)"] = text;
    if (path.length < 3) for (const sub of subcommands(text)) walk([...path, sub]);
  };
  walk([]);
  return pages;
};

const mask = (text: string): string =>
  text
    .replace(/\/(private\/)?(var\/folders|tmp)\/[^\s"'`)]+/g, "<TMP>")
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, "<DURATION>")
    .replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<TIMESTAMP>")
    .replace(/\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/g, "<CLOCK>")
    .replace(/\b\d{14}_/g, "<MIGRATION>_")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>")
    .replace(/(127\.0\.0\.1|localhost):\d+/g, "<HOST>")
    .replace(/\/t\/[^/\s"]+/g, "/t/<TEST>")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<JWT>")
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, "<KEY>")
    // A task spinner only shows after 200ms, so whether it drew depends on timing.
    // oxlint-disable-next-line no-control-regex -- matches the cursor hide/show escapes around it
    .replace(/\u001b\[\?25l[\s\S]*?\u001b\[\?25h/g, "")
    .replace(/│\n◇ {2}[^\n]*\n/g, "");

type Run = { stdout?: string; stderr?: string; exitCode?: number; error?: string } | null;

const compareScenarios = (baseDir: string, newDir: string): string[] => {
  const diffs: string[] = [];
  for (const file of readdirSync(baseDir).sort()) {
    const newFile = join(newDir, file);
    if (!existsSync(newFile)) {
      diffs.push(`${file}: no record from the current build`);
      continue;
    }
    const base = JSON.parse(readFileSync(join(baseDir, file), "utf8"));
    const next = JSON.parse(readFileSync(newFile, "utf8"));
    for (const mode of ["piped", "tty"] as const) {
      const a: Run = base[mode];
      const b: Run = next[mode];
      for (const key of ["stdout", "stderr", "exitCode"] as const) {
        const left = mask(String(a?.[key] ?? ""));
        const right = mask(String(b?.[key] ?? ""));
        if (left !== right) {
          diffs.push(
            `${file} ${mode} ${key}\n  ${ref}: ${JSON.stringify(left)}\n  now: ${JSON.stringify(right)}`,
          );
        }
      }
    }
  }
  return diffs;
};

try {
  const baseDist = buildBase();
  const baseOut = join(work, "records-base");
  const newOut = join(work, "records-now");
  capture(baseDist, baseOut);
  capture(currentDist, newOut);

  const diffs = compareScenarios(baseOut, newOut);
  const baseHelp = helpPages(baseDist);
  const newHelp = helpPages(currentDist);
  for (const [page, text] of Object.entries(baseHelp)) {
    if (newHelp[page] !== text) diffs.push(`help: ${page}`);
  }

  const scenarios = readdirSync(baseOut).length;
  const pages = Object.keys(baseHelp).length;
  if (diffs.length > 0) {
    console.log(diffs.join("\n\n"));
    console.log(
      `\n${diffs.length} differences from ${ref} (${scenarios} scenarios, ${pages} help pages)`,
    );
    process.exitCode = 1;
  } else {
    console.log(`Output matches ${ref}: ${scenarios} scenarios, ${pages} help pages`);
  }
} finally {
  spawnSync("git", ["worktree", "remove", "--force", join(work, "base")], { cwd: repoRoot });
  rmSync(work, { recursive: true, force: true });
}
