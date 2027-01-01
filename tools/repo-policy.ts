/**
 * Checks the repository conventions that are mechanical enough to verify without a reviewer.
 * Usage: bun tools/repo-policy.ts [check|report|baseline]
 *
 * Existing violations are recorded per rule and file in `repo-policy.baseline.json`. A file with
 * more violations than its baseline fails; a file with fewer fails until `pnpm policy:baseline`
 * lowers the entry. That command never adds an entry or raises a count.
 */

import { BunServices } from "@effect/platform-bun";
import { Array as Arr, Console, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { YAML } from "bun";
import { posix } from "node:path";
import process from "node:process";

interface Violation {
  readonly rule: RuleName;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

interface TrackedFile {
  readonly path: string;
  readonly symlink: boolean;
}

type RuleName = (typeof RULES)[number];

const RULES = [
  "test-tier-name",
  "commit-scope-sync",
  "package-runner",
  "lint-disable-reason",
  "agent-file-link",
  "instruction-link",
  "instruction-budget",
  "config-context-reload",
  "v3-result-encode-caller",
  "comment-section-banner",
  "doc-reference",
  "comment-filler-word",
  "comment-caps-emphasis",
  "comment-ticket-provenance",
  "comment-ratio",
] as const;

const BASELINE_FILE = "tools/repo-policy.baseline.json";

/** Rule → file → violations that existed when the rule was added. */
const Baseline = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite)),
);

/** Byte ceilings for the instruction files an agent loads without asking. */
const INSTRUCTION_BUDGET: Readonly<Record<string, number>> = {
  "AGENTS.md": 1_000,
};
const DEFAULT_INSTRUCTION_BUDGET = 2_000;

const VITEST_CONFIG = /^(apps|packages)\/[^/]+\/vitest\.config\.ts$/;
const VITEST_TIER = /\*\*\/\*\.([a-z0-9]+)\.test\.ts/g;
const COMMENT_RATIO_LIMIT = 0.25;
const COMMENT_RATIO_MIN_CODE_LINES = 40;

class RepoPolicyError extends Schema.TaggedError<
  RepoPolicyError,
  { readonly brand: unique symbol }
>()("RepoPolicyError", { message: Schema.String }) {}

class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  { message: Schema.String },
) {}

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const fail = (message: string) => new RepoPolicyError({ message });

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
);

const CommitlintConfig = Schema.Struct({
  default: Schema.Struct({
    rules: Schema.Struct({
      "scope-enum": Schema.Tuple([Schema.Finite, Schema.String, Schema.Array(Schema.String)]),
    }),
  }),
});

const PullRequestLintWorkflow = Schema.Struct({
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      steps: Schema.optional(
        Schema.Array(
          Schema.Struct({
            uses: Schema.optional(Schema.String),
            with: Schema.optional(Schema.Struct({ scopes: Schema.optional(Schema.String) })),
          }),
        ),
      ),
    }),
  ),
});

const isSource = (file: string) =>
  /^(apps|packages|tools)\/.*\.(ts|tsx|js|mjs)$/.test(file) &&
  !/(^|\/)(generated[^/]*|testdata|fixtures|database\.types\.ts)(\/|$)/.test(file) &&
  !file.startsWith("apps/cli/src/shared/compute/stacks/");

const isInstruction = (file: string) =>
  /(^|\/)AGENTS\.md$/.test(file) || /^\.agents\/skills\/.*\.md$/.test(file);

const isRunnerSurface = (file: string) =>
  /^\.github\/(workflows|actions)\/.*\.ya?ml$/.test(file) || file.startsWith(".husky/");

/**
 * Line numbers that start inside a template literal's text, such as the config template that
 * `init` writes. Those lines are output, not comments, whatever they start with. A lexer-light
 * scan: it skips comments and quoted strings, and tracks `${…}` nesting, but not regex literals.
 */
const templateLines = (text: string): ReadonlySet<number> => {
  const inside = new Set<number>();
  const stack: Array<"template" | number> = [];
  let line = 1;
  let index = 0;
  const newline = () => {
    line += 1;
    if (stack.at(-1) === "template") inside.add(line);
  };
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    const top = stack.at(-1);
    if (char === "\n") {
      newline();
      index += 1;
    } else if (top === "template") {
      if (char === "\\") {
        if (next === "\n") newline();
        index += 2;
      } else if (char === "`") {
        stack.pop();
        index += 1;
      } else if (char === "$" && next === "{") {
        stack.push(0);
        index += 2;
      } else {
        index += 1;
      }
    } else if (char === "/" && next === "/") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (let at = index; at < stop; at += 1) if (text[at] === "\n") newline();
      index = stop;
    } else if (char === '"' || char === "'") {
      index += 1;
      while (index < text.length && text[index] !== char && text[index] !== "\n") {
        index += text[index] === "\\" ? 2 : 1;
      }
      if (text[index] === char) index += 1;
    } else if (char === "`") {
      stack.push("template");
      index += 1;
    } else {
      if (typeof top === "number" && char === "{") stack[stack.length - 1] = top + 1;
      if (typeof top === "number" && char === "}") {
        if (top === 0) stack.pop();
        else stack[stack.length - 1] = top - 1;
      }
      index += 1;
    }
  }
  return inside;
};

const commentText = (line: string) => {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")
    ? trimmed
    : undefined;
};

const FILLER_WORD = /\b(deliberately|crucially|exactly)\b/i;
const CAPS_EMPHASIS =
  /\b(NEVER|MUST|ALWAYS|IMPORTANT|DO NOT)\b|\bNOT\b(?! (NULL|EXISTS|IN|LIKE|VALID)\b)/;
const SECTION_BANNER = /^(\/\/|\/\*|\*)\s*[-=#*~]{6,}/;
const TICKET = /\b(?!(?:SHA|UTF|ISO|RFC|ECMA|HTTP|CVE|GHSA|PGRST|SQLSTATE)-)[A-Z]{3,8}-\d{3,}\b/;
const LINT_DISABLE = /\b(oxlint|eslint)-disable(-next-line|-line)?\b/;
const LINT_DIRECTIVE = /(\/\/|\/\*)\s*(oxlint|eslint)-disable(-next-line|-line)?\b(.*)/;
const RUNNER = /\b(npm|yarn) run\b|\bbun run (?![\w./-]*[./])/;
const CONFIG_CONTEXT_LOAD = /\bloadResolvedConfigContext\(/g;
const V3_RESULT_ENCODE = /\bonV3ResultEncode\b/;
/** The executor that defines the hook, and the commands that shipped the bytes it preserves. */
const V3_RESULT_ENCODE_CALLERS: ReadonlySet<string> = new Set([
  "apps/cli/src/command-internal/command-executor.ts",
  "apps/cli/src/commands/backups/list/list.command.ts",
  "apps/cli/src/commands/backups/restore/restore.command.ts",
  "apps/cli/src/commands/branches/create/create.command.ts",
  "apps/cli/src/commands/branches/list/list.command.ts",
  "apps/cli/src/commands/branches/pause/pause.command.ts",
  "apps/cli/src/commands/branches/unpause/unpause.command.ts",
  "apps/cli/src/commands/branches/update/update.command.ts",
  "apps/cli/src/commands/functions/list/list.command.ts",
  "apps/cli/src/commands/logs/logs.sources.ts",
  "apps/cli/src/commands/orgs/create/create.command.ts",
  "apps/cli/src/commands/orgs/list/list.command.ts",
  "apps/cli/src/commands/network-bans/get/get.command.ts",
  "apps/cli/src/commands/network-bans/remove/remove.command.ts",
  "apps/cli/src/commands/network-restrictions/get/get.command.ts",
  "apps/cli/src/commands/network-restrictions/update/update.command.ts",
  "apps/cli/src/commands/projects/api-keys/api-keys.command.ts",
  "apps/cli/src/commands/projects/create/create.command.ts",
  "apps/cli/src/commands/projects/delete/delete.command.ts",
  "apps/cli/src/commands/projects/list/list.command.ts",
  "apps/cli/src/commands/secrets/list/list.command.ts",
  "apps/cli/src/commands/services/services.command.ts",
  "apps/cli/src/commands/status/status.command.ts",
  "apps/cli/src/commands/postgres-config/postgres-config.shared.ts",
  "apps/cli/src/commands/notebooks/notebooks.output.ts",
  "apps/cli/src/commands/snippets/snippets.delivery.ts",
  "apps/cli/src/commands/ssl-enforcement/ssl-enforcement.delivery.ts",
  "apps/cli/src/commands/sso/sso.delivery.ts",
  "apps/cli/src/commands/domains/domains.delivery.ts",
  "apps/cli/src/commands/vanity-subdomains/vanity-subdomains.delivery.ts",
]);
const DOC_REFERENCE = /(?<![\w./*-])(?:\.{1,2}\/)*(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.md\b/g;

/**
 * Whether a Markdown path named in `file` resolves relative to the file or to one of its
 * ancestor directories (the package root, the repo root). A path whose first directory exists
 * under none of those is an example, not a reference, and is not checked.
 */
const docExists = (
  file: string,
  reference: string,
  known: ReadonlySet<string>,
  dirs: ReadonlySet<string>,
) => {
  const dir = posix.dirname(file);
  const parts = dir === "." ? [] : dir.split("/");
  const bases = ["", ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))];
  if (known.has(posix.join(dir, reference))) return true;
  if (reference.startsWith(".")) return false;
  const [first = ""] = reference.split("/");
  if (reference.includes("/") && !bases.some((base) => dirs.has(posix.join(base, first)))) {
    return true;
  }
  return bases.some((base) => known.has(posix.join(base, reference)));
};

const sourceViolations = (
  file: string,
  text: string,
  known: ReadonlySet<string>,
  dirs: ReadonlySet<string>,
): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = [];
  const lines = text.split("\n");
  const inTemplate = templateLines(text);
  const commentAt = (raw: string, line: number) =>
    inTemplate.has(line) ? undefined : commentText(raw);
  const codeOnly = lines
    .map((raw, index) => (commentAt(raw, index + 1) === undefined ? raw : ""))
    .join("\n");
  if (
    file.startsWith("apps/cli/src/") &&
    !file.endsWith(".test.ts") &&
    (codeOnly.match(CONFIG_CONTEXT_LOAD) ?? []).length > 1
  ) {
    violations.push({
      rule: "config-context-reload",
      file,
      message:
        "`loadResolvedConfigContext` is called more than once; load the config once and pass the result down.",
    });
  }
  if (
    file.startsWith("apps/cli/src/") &&
    !file.endsWith(".test.ts") &&
    !V3_RESULT_ENCODE_CALLERS.has(file) &&
    V3_RESULT_ENCODE.test(codeOnly)
  ) {
    violations.push({
      rule: "v3-result-encode-caller",
      file,
      message:
        "`hooks.onV3ResultEncode` only preserves output that shipped in v3; use standard result delivery.",
    });
  }
  let comments = 0;
  let code = 0;
  lines.forEach((raw, index) => {
    const line = index + 1;
    const comment = commentAt(raw, line);
    const directive = inTemplate.has(line) ? null : LINT_DIRECTIVE.exec(raw);
    if (directive !== null && !/ -- \S/.test(directive[4] ?? "")) {
      violations.push({
        rule: "lint-disable-reason",
        file,
        line,
        message: "Give the lint disable a short reason after ` -- `.",
      });
    }
    if (comment === undefined) {
      if (raw.trim() !== "") code += 1;
      return;
    }
    comments += 1;
    if (LINT_DISABLE.test(comment)) return;
    for (const match of comment.replace(/\w+:\/\/\S+/g, "").matchAll(DOC_REFERENCE)) {
      if (!docExists(file, match[0], known, dirs)) {
        violations.push({
          rule: "doc-reference",
          file,
          line,
          message: `\`${match[0]}\` does not exist; point at a file that does or state the reason inline.`,
        });
      }
    }
    if (SECTION_BANNER.test(comment)) {
      violations.push({
        rule: "comment-section-banner",
        file,
        line,
        message: "Drop the section banner; split the file or name the code instead.",
      });
    }
    if (FILLER_WORD.test(comment)) {
      violations.push({
        rule: "comment-filler-word",
        file,
        line,
        message: "Drop `deliberately`, `crucially` and `exactly`; state the constraint itself.",
      });
    }
    if (CAPS_EMPHASIS.test(comment)) {
      violations.push({
        rule: "comment-caps-emphasis",
        file,
        line,
        message: "Write the comment without all-caps emphasis.",
      });
    }
    if (TICKET.test(comment) && !/TODO\([A-Z]+-\d+\)/.test(comment)) {
      violations.push({
        rule: "comment-ticket-provenance",
        file,
        line,
        message: "A ticket ID belongs in `TODO(ID):`; link an ADR or doc for the decision.",
      });
    }
  });
  if (code >= COMMENT_RATIO_MIN_CODE_LINES && comments > code * COMMENT_RATIO_LIMIT) {
    violations.push({
      rule: "comment-ratio",
      file,
      message: `${comments} comment lines for ${code} code lines; move the prose into docs.`,
    });
  }
  return violations;
};

/** A test file must use a tier that its workspace's Vitest config runs, or it never runs. */
const testTierViolations = (
  file: string,
  tiersByWorkspace: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<Violation> => {
  if (!/^(apps|packages)\/.*\.test\.tsx?$/.test(file)) return [];
  const workspace = file.split("/").slice(0, 2).join("/");
  const tiers = tiersByWorkspace.get(workspace) ?? [];
  if (
    tiers.some((tier) => file.endsWith(`.${tier}.test.ts`) || file.endsWith(`.${tier}.test.tsx`))
  ) {
    return [];
  }
  return [
    {
      rule: "test-tier-name",
      file,
      message:
        tiers.length === 0
          ? `${workspace} has no Vitest config, so this test never runs.`
          : `Name the test \`*.{${tiers.join(",")}}.test.ts\`; ${workspace}'s Vitest config runs only those tiers.`,
    },
  ];
};

const runnerViolations = (file: string, text: string): ReadonlyArray<Violation> =>
  text.split("\n").flatMap((raw, index) =>
    RUNNER.test(raw) && !raw.trimStart().startsWith("#")
      ? [
          {
            rule: "package-runner" as const,
            file,
            line: index + 1,
            message: "Run package scripts with `pnpm <script>`, not npm, yarn or `bun run`.",
          },
        ]
      : [],
  );

const run = Effect.fn("RepoPolicy.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd }));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
      return yield* fail(
        `\`${command} ${args.join(" ")}\` exited with code ${exitCode}: ${stderr.trim()}`,
      );
    }
    return stdout;
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) => fail(describe(cause))),
  );
});

/**
 * Files in the working tree: tracked ones that still exist plus untracked ones that are not
 * ignored, so a local run sees what the next commit will contain.
 */
const trackedFiles = Effect.fn("RepoPolicy.trackedFiles")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const split = (listing: string) => listing.split("\0").filter((entry) => entry !== "");
  const indexed = split(yield* run("git", ["ls-files", "-s", "-z"], repoRoot)).map(
    (entry): TrackedFile => {
      const [meta = "", name = ""] = entry.split("\t");
      return { path: name, symlink: meta.startsWith("120000") };
    },
  );
  const untracked = yield* Effect.forEach(
    split(yield* run("git", ["ls-files", "--others", "--exclude-standard", "-z"], repoRoot)),
    (name) =>
      fs.readLink(path.join(repoRoot, name)).pipe(
        Effect.match({
          onFailure: (): TrackedFile => ({ path: name, symlink: false }),
          onSuccess: (): TrackedFile => ({ path: name, symlink: true }),
        }),
      ),
  );
  const present = yield* Effect.filter(
    [...indexed, ...untracked],
    (file) => {
      const absolute = path.join(repoRoot, file.path);
      // A dangling link still counts as present; `exists` follows links, so check the link first.
      return file.symlink
        ? fs.readLink(absolute).pipe(
            Effect.as(true),
            Effect.catch(() => fs.exists(absolute)),
          )
        : fs.exists(absolute);
    },
    { concurrency: 16 },
  );
  yield* Effect.annotateCurrentSpan({ files: present.length });
  return present;
});

const commitScopeViolations = Effect.fn("RepoPolicy.commitScopes")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workflowFile = ".github/workflows/lint-pull-request.yml";
  const module = yield* Effect.tryPromise({
    try: () => import(path.join(repoRoot, "commitlint.config.js")),
    catch: describe,
  });
  const config = yield* Schema.decodeUnknownEffect(CommitlintConfig)(module);
  const text = yield* fs.readFileString(path.join(repoRoot, workflowFile));
  const parsed = yield* Effect.try({ try: () => YAML.parse(text), catch: describe });
  const workflow = yield* Schema.decodeUnknownEffect(PullRequestLintWorkflow)(parsed);
  const validator = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.uses?.startsWith("amannn/action-semantic-pull-request@") === true);
  if (validator?.with?.scopes === undefined) {
    return [
      {
        rule: "commit-scope-sync",
        file: workflowFile,
        message: "The PR-title validator step or its `scopes` input is missing.",
      } satisfies Violation,
    ];
  }
  const mirrored = validator.with.scopes
    .split("\n")
    .map((scope) => scope.trim())
    .filter((scope) => scope !== "");
  const declared = config.default.rules["scope-enum"][2];
  const drift = [
    ...Arr.difference(declared, mirrored).map(
      (scope) => `${scope} is missing from ${workflowFile}`,
    ),
    ...Arr.difference(mirrored, declared).map(
      (scope) => `${scope} is missing from commitlint.config.js`,
    ),
  ];
  return drift.map((message): Violation => ({
    rule: "commit-scope-sync",
    file: workflowFile,
    message,
  }));
});

const agentFileLinkViolations = Effect.fn("RepoPolicy.agentFileLinks")(function* (
  repoRoot: string,
  files: ReadonlyArray<TrackedFile>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const expectLink = Effect.fnUntraced(function* (file: TrackedFile, target: string) {
    const absolute = path.join(repoRoot, file.path);
    // With `core.symlinks=false`, Git checks a link out as a plain file holding its target.
    const actual = file.symlink
      ? yield* fs.readLink(absolute).pipe(
          Effect.catch(() => fs.readFileString(absolute)),
          Effect.map((text) => text.trim()),
          Effect.orElseSucceed(() => ""),
        )
      : "";
    if (actual !== target) {
      return [
        {
          rule: "agent-file-link" as const,
          file: file.path,
          message: `Must be a symlink to \`${target}\` so every agent reads one source.`,
        },
      ];
    }
    return (yield* fs.exists(path.join(path.dirname(absolute), target)))
      ? []
      : [
          {
            rule: "agent-file-link" as const,
            file: file.path,
            message: `Links to \`${target}\`, which does not exist.`,
          },
        ];
  });
  const claude = files.filter((file) => /(^|\/)CLAUDE\.md$/.test(file.path));
  const tracked = new Set(files.map((file) => file.path));
  const unlinked = files
    .filter((file) => /(^|\/)AGENTS\.md$/.test(file.path))
    .filter((file) => !tracked.has(file.path.replace(/AGENTS\.md$/, "CLAUDE.md")))
    .map((file): Violation => ({
      rule: "agent-file-link",
      file: file.path,
      message: "Add a sibling `CLAUDE.md` symlink to `AGENTS.md` so every agent reads it.",
    }));
  const skills = files.filter((file) => /^\.claude\/skills\/[^/]+$/.test(file.path));
  const checked = yield* Effect.forEach(
    [
      ...claude.map((file) => expectLink(file, "AGENTS.md")),
      ...skills.map((file) => expectLink(file, `../../.agents/skills/${path.basename(file.path)}`)),
    ],
    (effect) => effect,
  );
  const copies = files
    .filter((file) => /^\.claude\/skills\/[^/]+\/.+/.test(file.path))
    .map((file): Violation => ({
      rule: "agent-file-link",
      file: file.path,
      message: "Keep skills in `.agents/skills/` and symlink the directory from `.claude/skills/`.",
    }));
  return [...checked.flat(), ...copies, ...unlinked];
});

const instructionViolations = Effect.fn("RepoPolicy.instructions")(function* (
  repoRoot: string,
  file: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const violations: Array<Violation> = [];
  const budget = file.endsWith("AGENTS.md")
    ? (INSTRUCTION_BUDGET[file] ?? DEFAULT_INSTRUCTION_BUDGET)
    : undefined;
  const bytes = new TextEncoder().encode(text.replaceAll("\r\n", "\n")).length;
  if (budget !== undefined && bytes > budget) {
    violations.push({
      rule: "instruction-budget",
      file,
      message: `${bytes} bytes exceeds the ${budget}-byte budget; replace prose with a check or a link before adding more.`,
    });
  }
  const prose = text.replace(/```[\s\S]*?```/g, "");
  const targets = [...prose.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1] ?? "")
    .filter((target) => !/^([a-z]+:|#)/i.test(target))
    .map((target) => target.split("#")[0] ?? "");
  for (const target of Arr.dedupe(targets)) {
    const resolved = path.resolve(repoRoot, path.dirname(file), target);
    if (!(yield* fs.exists(resolved))) {
      violations.push({
        rule: "instruction-link",
        file,
        message: `Link target \`${target}\` does not exist.`,
      });
    }
  }
  return violations;
});

const collect = Effect.fn("RepoPolicy.collect")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* trackedFiles(repoRoot);
  const known = new Set(files.map((file) => file.path));
  const dirs = new Set(
    files.flatMap((file) =>
      file.path
        .split("/")
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
    ),
  );
  const tiersByWorkspace = new Map(
    yield* Effect.forEach(
      files.filter((file) => VITEST_CONFIG.test(file.path)),
      Effect.fnUntraced(function* (file) {
        const text = yield* fs.readFileString(path.join(repoRoot, file.path));
        const tiers = Arr.dedupe([...text.matchAll(VITEST_TIER)].map((match) => match[1] ?? ""));
        return [path.dirname(file.path), tiers] as const;
      }),
    ),
  );
  const perFile = yield* Effect.forEach(
    files.filter((file) => !file.symlink),
    Effect.fnUntraced(function* (file) {
      const name = file.path;
      const tier = testTierViolations(name, tiersByWorkspace);
      const manifest = path.basename(name) === "package.json";
      if (!isSource(name) && !isInstruction(name) && !isRunnerSurface(name) && !manifest) {
        return tier;
      }
      const text = yield* fs.readFileString(path.join(repoRoot, name));
      if (isSource(name)) return [...tier, ...sourceViolations(name, text, known, dirs)];
      if (isInstruction(name)) return yield* instructionViolations(repoRoot, name, text);
      if (isRunnerSurface(name)) return runnerViolations(name, text);
      const scripts = (yield* Schema.decodeEffect(PackageManifest)(text)).scripts ?? {};
      return runnerViolations(name, Object.values(scripts).join("\n")).map((violation) => ({
        ...violation,
        line: undefined,
      }));
    }),
    { concurrency: 16 },
  );
  const violations: ReadonlyArray<Violation> = [
    ...perFile.flat(),
    ...(yield* commitScopeViolations(repoRoot)),
    ...(yield* agentFileLinkViolations(repoRoot, files)),
  ];
  yield* Effect.annotateCurrentSpan({ violations: violations.length });
  return violations;
});

const formatViolation = (violation: Violation) =>
  `  ${violation.file}${violation.line === undefined ? "" : `:${violation.line}`} ${violation.message}`;

const main = Effect.fn("RepoPolicy.main")(function* (mode: string) {
  if (mode !== "check" && mode !== "report" && mode !== "baseline") {
    return yield* new UsageError({
      message: "Usage: bun tools/repo-policy.ts [check|report|baseline]",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dir, "..");
  const baselinePath = path.join(repoRoot, BASELINE_FILE);
  const violations = yield* collect(repoRoot).pipe(
    Effect.mapError((cause) => fail(describe(cause))),
  );
  const counts = (rule: RuleName) =>
    Arr.groupBy(
      violations.filter((violation) => violation.rule === rule),
      (violation) => violation.file,
    );
  const baseline = yield* fs.readFileString(baselinePath).pipe(
    Effect.flatMap(Schema.decodeEffect(Baseline)),
    Effect.mapError((cause) => fail(describe(cause))),
  );
  if (mode === "baseline") {
    const kept: Array<string> = [];
    const next = Object.fromEntries(
      RULES.map((rule) => {
        const byFile = counts(rule);
        const allowed = baseline[rule] ?? {};
        const entries = Object.keys(byFile)
          .sort()
          .flatMap((file) => {
            const found = byFile[file]?.length ?? 0;
            const limit = allowed[file] ?? 0;
            if (found > limit) kept.push(`${rule}: ${file} has ${found}, baseline ${limit}.`);
            const count = Math.min(found, limit);
            return count > 0 ? [[file, count] as const] : [];
          });
        return [rule, Object.fromEntries(entries)] as const;
      }).filter(([, byFile]) => Object.keys(byFile).length > 0),
    );
    yield* fs.writeFileString(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    yield* Console.log(`Wrote ${BASELINE_FILE}.`);
    if (kept.length > 0) {
      yield* Console.log(
        [
          "The baseline only goes down; fix these, or edit the file by hand if a reviewer agrees:",
          ...kept.map((entry) => `  ${entry}`),
        ].join("\n"),
      );
    }
    return;
  }
  const failures: Array<string> = [];
  const stale: Array<string> = [];
  for (const rule of RULES) {
    const byFile = counts(rule);
    const allowed = baseline[rule] ?? {};
    if (mode === "report") {
      const total = Object.values(byFile).reduce((sum, found) => sum + found.length, 0);
      const baselined = Object.values(allowed).reduce((sum, count) => sum + count, 0);
      yield* Console.log(`${rule}: ${total} (baseline ${baselined})`);
      continue;
    }
    for (const file of Arr.dedupe([...Object.keys(byFile), ...Object.keys(allowed)]).sort()) {
      const found = byFile[file] ?? [];
      const limit = allowed[file] ?? 0;
      if (found.length > limit) {
        failures.push(
          `${rule}: ${file} has ${found.length}, baseline ${limit}.`,
          ...found.map(formatViolation),
        );
      } else if (found.length < limit) {
        stale.push(`${rule}: ${file} has ${found.length}, baseline ${limit}.`);
      }
    }
  }
  if (stale.length > 0) {
    failures.push(
      `Fewer violations than the baseline; run \`pnpm policy:baseline\` and commit ${BASELINE_FILE}:`,
      ...stale.map((line) => `  ${line}`),
    );
  }
  if (failures.length > 0) return yield* fail(failures.join("\n"));
});

process.exit(
  await Effect.runPromise(
    main(process.argv[2] ?? "check").pipe(
      Effect.as(0),
      Effect.catch((error) =>
        Console.error(error.message).pipe(Effect.as(error._tag === "UsageError" ? 2 : 1)),
      ),
      Effect.provide(BunServices.layer),
    ),
  ),
);
