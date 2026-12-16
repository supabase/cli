/* oxlint-disable effecttsgo/global-console, effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/process-env, effecttsgo/new-promise, effecttsgo/global-timers -- standalone Bun dev script for the output gallery, not CLI runtime code */
/* Captures every outcome of one command for the gallery: the command runs once per outcome against
   a fake Management API, prompts are answered by key presses, and an agent run shows what happens
   with no one to ask. The screen is kept at each question (when the key is sent) and during each
   wait, so a panel reads as the whole sequence. Writes one flow record per command into
   <records-dir>/flows.
   Usage: bun scripts/gallery-flows.ts <records-dir> [command prefix] */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startPgMock } from "../src/server/pg-mock.ts";
import { fixtureKey, REPLAY_PROJECT_REF } from "../src/server/placeholder.ts";

const GALLERY_COLUMNS = Number(process.env["GALLERY_COLUMNS"]) || 160;
const REF = "abcdefghijklmnopqrst";
const CLI_MAIN = resolve(import.meta.dir, "../../cli/src/main.ts");

/** One moment before the end: a question (the screen when the key is sent) or a wait. */
interface Step {
  readonly kind: "question" | "wait";
  /** Length of the output stream at that moment. */
  readonly at: number;
  readonly key?: string;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  steps?: ReadonlyArray<Step>;
}

/** A failure the fake API returns for every matching request during one run. */
interface Fault {
  readonly method: string;
  /** The request path; `*` stands for one path segment. */
  readonly path: string;
  readonly status: number;
  readonly message: string;
}

/** How the fake API behaves for one run. */
interface Scenario {
  readonly enabled: boolean;
  readonly setup: "succeeded" | "failed";
  readonly teardown: "none" | "disabled" | "deletion_failed";
  readonly faults: ReadonlyArray<Fault>;
  /** Responses that replace the recorded fixtures, keyed by "METHOD /path". */
  readonly routes: Readonly<Record<string, readonly [number, unknown]>>;
}

/** One outcome of the command. */
interface Variant {
  readonly label: string;
  /** Keys typed, in order, at each prompt. */
  readonly keys?: ReadonlyArray<string>;
  readonly scenario?: Partial<Scenario>;
  /** Runs as a coding agent would: no terminal, agent output. */
  readonly agent?: boolean;
  /** Why this outcome matters, shown as a margin note. */
  readonly note?: string;
  /** The answer is a refusal, though no key is n (a mistyped name). */
  readonly cancels?: boolean;
  /** Arguments for this outcome alone, such as leaving one out so the command asks for it. */
  readonly args?: ReadonlyArray<string>;
}

interface CommandFlow {
  /** The command's words, when its first argument looks like one (a branch name). */
  readonly name?: string;
  readonly args: ReadonlyArray<string>;
  readonly variants: ReadonlyArray<Variant>;
  /** Appends --remote=<ref>; off for commands that take no project. */
  readonly remote?: boolean;
  /** Responses every outcome of this command gets, keyed by "METHOD /path". */
  readonly routes?: Readonly<Record<string, readonly [number, unknown]>>;
  /** Files written into a fresh project folder before each run, by relative path. */
  readonly files?: Readonly<Record<string, string>>;
  /** Extra environment for every run. */
  readonly env?: Readonly<Record<string, string>>;
  /** Files written into HOME before each run, by relative path. */
  readonly homeFiles?: Readonly<Record<string, string>>;
}

/* ---------- fake Warehouse API ---------- */

const BASE = `/v2/projects/${REF}/warehouse`;
const SELECTION = "ab".repeat(32);
const TEARDOWN = "7579647f-2cdc-466c-982e-425958a2f985";
const OBSERVED = "2026-12-13T10:00:00Z";
const DEFAULT_SCENARIO: Scenario = {
  enabled: true,
  setup: "succeeded",
  teardown: "none",
  faults: [],
  routes: {},
};

let scenario: Scenario = DEFAULT_SCENARIO;
let setupReads = 0;
let teardownReads = 0;

const table = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: String(id),
  type: "warehouse_table",
  attributes: {
    schema: "public",
    name,
    warehouse_name: `"public"."${name}"`,
    status: "live",
    replication_state: "following_wal",
    lag_ms: 120,
    observed_at: OBSERVED,
    ...extra,
  },
});

const statusBody = () => ({
  data: {
    type: "warehouse_context",
    id: REF,
    attributes: scenario.enabled
      ? {
          enabled: true,
          status: "ready",
          configured_readiness: "ready",
          query_connectivity: "not_checked",
          observed_at: OBSERVED,
          tables: {
            status: "available",
            counts: { following_wal: 1, copying_table: 1, error: 0 },
            items: [
              {
                id: 16385,
                schema: "public",
                name: "orders",
                replication_state: "following_wal",
                sync_lag: 120,
              },
              {
                id: 16402,
                schema: "public",
                name: "events",
                replication_state: "copying_table",
                sync_lag: null,
              },
            ],
          },
          replication: { status: "running", apply_lag: 120 },
        }
      : {
          enabled: false,
          status: "disabled",
          configured_readiness: "not_ready",
          query_connectivity: "not_checked",
          observed_at: OBSERVED,
          tables: null,
          replication: null,
        },
  },
});

const setupBody = (status: string) => ({
  data: {
    type: "warehouse_setup",
    id: SELECTION,
    attributes: {
      selection_id: SELECTION,
      status,
      ...(status === "failed"
        ? {
            status_error:
              "The replication slot could not be created: max_replication_slots is reached.",
          }
        : {}),
      setup_status:
        status === "succeeded" ? "complete" : status === "failed" ? "failed" : "in_progress",
      steps: [
        { name: "warehouse_pipeline", status: status === "failed" ? "failed" : "completed" },
        { name: "warehouse_copy", status: status === "succeeded" ? "completed" : "pending" },
      ],
    },
  },
});

const teardownBody = (lifecycle: string) => ({
  data: {
    type: "warehouse_teardown",
    id: TEARDOWN,
    attributes: {
      lifecycle_status: lifecycle,
      delete_data: false,
      updated_at: OBSERVED,
      cleanup_error:
        lifecycle === "deletion_failed"
          ? "The Storage bucket could not be emptied; retry the disable."
          : null,
    },
  },
});

const metric = (id: string, definition: string, unit: number) => ({
  data: [
    {
      type: "warehouse_metric",
      id,
      attributes: {
        aggregation: id.split("_").at(-1),
        definition,
        effective: { start: 1797150000, end: 1797151800, step: 60 },
        availability: "complete",
        series: [
          {
            labels: { scope: "project" },
            points: Array.from({ length: 6 }, (_, i) => ({
              timestamp: 1797151440 + i * 60,
              value: Math.round((unit + i * unit * 0.07) * 1000) / 1000,
            })),
          },
        ],
      },
    },
  ],
});

const change = (type: string, extra: Record<string, unknown> = {}) => ({
  data: {
    type,
    id: "chg_1",
    attributes: { schema: "public", table: "customers", status: "pending", ...extra },
  },
});

const layoutBody = (id: string, applicationStatus?: string) => ({
  data: {
    id,
    type: "warehouse_table_layout",
    attributes: {
      schema: "public",
      name: "orders",
      ...(applicationStatus === undefined ? {} : { application_status: applicationStatus }),
      desired: {
        sort_by: null,
        partition_by: [{ column: "account_id", transform: { kind: "bucket", count: 16 } }],
      },
      observation_status: "observed",
      observed: {
        sort_by: [{ expression: '"created_at"', direction: "DESC", nulls: "NULLS_LAST" }],
        partition_by: [{ column: "account_id", transform: "bucket(16)" }],
        observed_at: OBSERVED,
      },
    },
  },
});

function route(method: string, path: string): [number, unknown] {
  if (method === "GET" && path === `/v1/projects/${REF}`) {
    return [
      200,
      {
        id: REF,
        ref: REF,
        name: "shop-prod",
        organization_id: "acme",
        organization_slug: "acme",
        region: "us-east-1",
        status: "ACTIVE_HEALTHY",
        database: {
          host: `db.${REF}.example.invalid`,
          version: "17.6.1.111",
          postgres_engine: "17",
          release_channel: "ga",
        },
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
  }
  if (method === "GET" && path === `/v1/projects/${REF}/branches`) {
    const branch = (id: string, name: string, ref: string, isDefault: boolean) => ({
      id,
      name,
      project_ref: ref,
      parent_project_ref: REF,
      is_default: isDefault,
      persistent: isDefault,
      status: "FUNCTIONS_DEPLOYED",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      with_data: false,
    });
    return [
      200,
      [
        branch("11111111-1111-4111-8111-111111111111", "main", REF, true),
        branch("22222222-2222-4222-8222-222222222222", "feature", "bbbbbbbbbbbbbbbbbbbb", false),
      ],
    ];
  }
  // The next look reads the branches to label an unverified target Production or Preview.
  if (method === "GET" && path === `/v1/projects/${REF}/branches`) return [...BRANCHES];
  const tableId = path.match(new RegExp(`^${BASE}/tables/(\\d+)(/layout)?$`));
  const id = tableId?.[1] ?? "";
  switch (`${method} ${tableId ? `${BASE}/tables/:id${tableId[2] ?? ""}` : path}`) {
    case `GET ${BASE}/status`:
      return [200, statusBody()];
    case `GET ${BASE}/connection`:
      return [
        200,
        {
          data: {
            type: "warehouse_connection",
            id: REF,
            attributes: {
              status: "available",
              query_connectivity: "not_checked",
              endpoint: "grpc+tls://wh.example.invalid:443",
              host: "wh.example.invalid",
              port: 443,
              tls: true,
            },
          },
        },
      ];
    case `POST ${BASE}/enable`:
      setupReads = 0;
      return [202, setupBody("pending")];
    case `GET ${BASE}/setups/current`:
      setupReads += 1;
      return [200, setupBody(setupReads < 2 ? "pending" : scenario.setup)];
    case `GET ${BASE}/tables`:
      return [
        200,
        {
          data: [
            table(16385, "orders"),
            table(16402, "events", {
              status: "syncing",
              replication_state: "copying_table",
              lag_ms: null,
            }),
          ],
        },
      ];
    case `GET ${BASE}/tables/:id`:
      return [
        200,
        {
          data: table(Number(id), "orders", {
            replication_feedback: {
              source: "pipeline_apply",
              active: true,
              write_lag_ms: 80,
              flush_lag_ms: 120,
            },
          }),
        },
      ];
    case `GET ${BASE}/tables/:id/layout`:
      return [200, layoutBody(id)];
    case `PATCH ${BASE}/tables/:id/layout`:
      return [200, layoutBody(id, "applied")];
    case `POST ${BASE}/replication/add`:
    case `POST ${BASE}/replication/remove`:
      return [202, change("warehouse_replication_change")];
    case `POST ${BASE}/replication/restart`:
      return [
        202,
        {
          data: {
            type: "warehouse_pipeline",
            id: "pipeline-1",
            attributes: { status: "restarting" },
          },
        },
      ];
    case `POST ${BASE}/replication/resync`:
      return [
        202,
        change("warehouse_replication_resync", { table: "orders", reset_state: "requested" }),
      ];
    case `GET ${BASE}/capacity`:
      return [
        200,
        metric("cpu_utilization_avg", "Average CPU use of the Warehouse compute.", 0.32),
      ];
    case `GET ${BASE}/ingestion-stats`:
      return [200, metric("ingested_rows_rate", "Rows written to the Warehouse per second.", 1240)];
    case `GET ${BASE}/query-stats`:
      return [
        200,
        metric(
          "query_duration_p95",
          "Executor duration through terminal outcome, including assignment wait and streaming.",
          0.18,
        ),
      ];
    case `GET ${BASE}/storage-stats`:
      return [
        200,
        metric("stored_bytes_max", "Bytes stored in the Warehouse catalog and bucket.", 52_428_800),
      ];
    case `DELETE ${BASE}`:
      teardownReads = 0;
      return [202, teardownBody("disabling")];
    case `GET ${BASE}/teardowns/current`:
      if (scenario.teardown === "none")
        return [404, { message: "No Warehouse teardown exists for this project." }];
      teardownReads += 1;
      return [200, teardownBody(teardownReads < 2 ? "disabling" : scenario.teardown)];
    default:
      return recorded(method, path);
  }
}

/* ---------- every other endpoint: the e2e replay fixtures ---------- */

const FIXTURES = resolve(import.meta.dir, "../fixtures");
const UUID = "8f2c6c1e-4b7a-4d0e-9a51-2f3b8c9d0e1f";
/** Successful recorded responses by fixture key, from recorded/ first, then from scenarios. */
const fixtures = new Map<string, readonly [number, unknown]>();
const recordedDir = join(FIXTURES, "recorded");
for (const key of readdirSync(recordedDir)) {
  const file = join(recordedDir, key, "default.response.json");
  if (!existsSync(file)) continue;
  const { status, body } = JSON.parse(readFileSync(file, "utf8")) as {
    status: number;
    body: unknown;
  };
  if (status < 400) fixtures.set(key, [status, body ?? null]);
}
const scenariosDir = join(FIXTURES, "scenarios");
for (const name of readdirSync(scenariosDir)) {
  const file = join(scenariosDir, name, "interactions.json");
  if (!existsSync(file)) continue;
  const entries = JSON.parse(readFileSync(file, "utf8")) as ReadonlyArray<{
    request: { method: string; path: string };
    response: { status: number; body?: unknown };
  }>;
  for (const { request, response } of entries) {
    const key = fixtureKey(request.method, request.path);
    if (response.status < 400 && !fixtures.has(key))
      fixtures.set(key, [response.status, response.body ?? null]);
  }
}

/** Endpoints a run asked for that had no response, reported after each command. */
const missing = new Set<string>();

/** Recorded fixtures stand in one ref and placeholder ids; the gallery shows its own. */
const localise = (body: unknown): unknown =>
  body === null
    ? null
    : JSON.parse(
        JSON.stringify(body)
          .replaceAll(REPLAY_PROJECT_REF, REF)
          .replaceAll("__UUID__", UUID)
          .replaceAll("cli-e2e-test", "shop-prod")
          .replaceAll("localhost:__PORT__", "localhost:3000")
          // Recorded names can carry a real account's email; the gallery never shows one.
          .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "you@example.com")
          .replaceAll("2000-01-01T00:00:00Z", OBSERVED),
      );

function recorded(method: string, path: string): [number, unknown] {
  const found = fixtures.get(fixtureKey(method, path.replaceAll(REF, REPLAY_PROJECT_REF)));
  if (found) return [found[0], localise(found[1])];
  missing.add(`${method} ${path}`);
  return [404, { message: `No route for ${method} ${path}` }];
}

const matches = (pattern: string, path: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]+")}$`).test(
    path,
  );

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    const fault = scenario.faults.find(
      (f) => f.method === request.method && matches(f.path, pathname),
    );
    if (fault) return Response.json({ message: fault.message }, { status: fault.status });
    const override = scenario.routes[`${request.method} ${pathname}`];
    const [status, body] = override ?? route(request.method, pathname);
    return status === 204 ? new Response(null, { status }) : Response.json(body, { status });
  },
});

/** A Postgres that answers every query with no rows, for the db commands. */
const pg = startPgMock();
pg.setState({ type: "fixture", fixture: { columns: ["version"], rows: [] } });
const DB_URL = `postgresql://postgres:postgres@127.0.0.1:${pg.port}/postgres`;

/* ---------- runs ---------- */

const home = mkdtempSync(join(tmpdir(), "gallery-flows-"));
const profilePath = join(home, "profile.yaml");
writeFileSync(
  profilePath,
  `name: gallery\napi_url: "http://127.0.0.1:${server.port}"\ndashboard_url: "http://127.0.0.1:${server.port}"\nproject_host: "example.invalid"\n`,
);
const TOKEN = `sbp_${"a".repeat(40)}`;

const writeTree = (root: string, files: Readonly<Record<string, string>> = {}) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

/** A fresh project folder per run, so one outcome's files never leak into the next. */
const prepare = (flow: CommandFlow): string => {
  const workdir = join(home, "my-app");
  rmSync(workdir, { recursive: true, force: true });
  mkdirSync(workdir, { recursive: true });
  writeTree(workdir, flow.files);
  writeTree(home, flow.homeFiles);
  return workdir;
};

const baseEnv = (workdir: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value === undefined ||
      /^(CLAUDE|AI_AGENT|CI$|NO_COLOR$|FORCE_COLOR$|TERM_PROGRAM|SUPABASE_)/.test(key)
    )
      continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    SUPABASE_ACCESS_TOKEN: TOKEN,
    SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "1",
    SUPABASE_NO_KEYRING: "1",
    SUPABASE_NO_UPDATE_NOTIFIER: "1",
    SUPABASE_TELEMETRY_DISABLED: "1",
    SUPABASE_PROFILE: profilePath,
    SUPABASE_WORKDIR: workdir,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
};

const LOOKS: ReadonlyArray<{ key: "tty" | "ttyNext" | "ttyNextAlt"; env: Record<string, string> }> =
  [
    { key: "tty", env: { SUPABASE_UI: "current" } },
    { key: "ttyNext", env: { SUPABASE_UI: "next" } },
    {
      key: "ttyNextAlt",
      env: {
        SUPABASE_UI: "next",
        SUPABASE_UI_GLYPHS: "heavy",
        SUPABASE_UI_COLORS: "brand",
        SUPABASE_UI_SPINNER: "dots",
        SUPABASE_UI_PICKER: "radio",
      },
    },
  ];

const argsOf = (flow: CommandFlow, variant: Variant) => [
  ...(variant.args ?? flow.args),
  ...(flow.remote === false ? [] : [`--remote=${REF}`]),
];

/** A prompt is on screen once the output has been still this long. */
const QUIET_MS = 600;
/** Output that keeps changing for this long, between two answers, is a wait worth showing. */
const WAIT_MS = 700;

/** The middle of each stretch of changing output between answers: a spinner, a poll. */
function waits(
  chunks: ReadonlyArray<{ t: number; end: number }>,
  answers: ReadonlyArray<number>,
  exitAt: number,
): Step[] {
  const found: Step[] = [];
  const marks = [0, ...answers, exitAt];
  for (let i = 0; i < marks.length - 1; i++) {
    const inside = chunks.filter((c) => c.t >= marks[i]! && c.t < marks[i + 1]!);
    if (inside.length < 4) continue;
    const first = inside[0]!;
    const last = inside.at(-1)!;
    if (last.t - first.t < WAIT_MS) continue;
    const middle = (first.t + last.t) / 2;
    const at = inside.reduce((a, b) => (Math.abs(b.t - middle) < Math.abs(a.t - middle) ? b : a));
    if (at.end < last.end) found.push({ kind: "wait", at: at.end });
  }
  return found;
}

async function runInTerminal(
  flow: CommandFlow,
  variant: Variant,
  env: Record<string, string>,
): Promise<RunResult> {
  const keys = variant.keys ?? [];
  const start = performance.now();
  const workdir = prepare(flow);
  const decoder = new TextDecoder();
  let output = "";
  let lastData = performance.now();
  const pending = [...keys];
  const chunks: Array<{ t: number; end: number }> = [];
  const questions: Array<Step & { t: number }> = [];
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...argsOf(flow, variant)], {
    cwd: workdir,
    env: { ...baseEnv(workdir), ...flow.env, ...env },
    terminal: {
      cols: GALLERY_COLUMNS,
      rows: 50,
      data: (_terminal, chunk) => {
        output += decoder.decode(chunk, { stream: true });
        lastData = performance.now();
        chunks.push({ t: lastData - start, end: output.length });
      },
    },
  });
  // Answer once the prompt has finished drawing and the screen is still, as a person would.
  const answer = setInterval(() => {
    const key = pending[0];
    if (key === undefined || output === "" || performance.now() - lastData < QUIET_MS) return;
    pending.shift();
    questions.push({ kind: "question", at: output.length, key, t: performance.now() - start });
    proc.terminal?.write(key);
    lastData = performance.now();
  }, 50);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, 30_000);
  const exitCode = await proc.exited;
  const exitAt = performance.now() - start;
  clearInterval(answer);
  clearTimeout(timer);
  proc.terminal?.close();
  if (pending.length > 0)
    console.warn(
      `  ${argsOf(flow, variant).join(" ")}: ${pending.length} prompt(s) never appeared`,
    );
  const steps = [
    ...questions.map(({ kind, at, key }) => ({ kind, at, key })),
    ...waits(
      chunks,
      questions.map((q) => q.t),
      exitAt,
    ),
  ].sort((a, b) => a.at - b.at);
  return { stdout: output, stderr: "", exitCode, durationMs: exitAt, timedOut, steps };
}

/** Runs the command as a coding agent would: piped, with the agent marker set. */
async function runAsAgent(flow: CommandFlow, variant: Variant): Promise<RunResult> {
  const start = performance.now();
  const workdir = prepare(flow);
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...argsOf(flow, variant)], {
    cwd: workdir,
    env: { ...baseEnv(workdir), ...flow.env, AI_AGENT: "gallery" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode, durationMs: performance.now() - start };
}

/* ---------- commands and their outcomes ---------- */

const refused = (
  method: string,
  path: string,
  status: number,
  message: string,
): Partial<Scenario> => ({
  faults: [{ method, path: `${BASE}${path}`, status, message }],
});
const NOT_ENABLED = "Warehouse is not enabled for this project.";
const ERROR_NOTE = "says what went wrong in plain words, and what to run next";
const ASK_NOTE = "shows what will change, and where, before asking";
const AGENT_NOTE = "safeguard for agents: no hidden prompt, it has to come back for a yes";

/** A read: it works, or the API answers with an error. */
const read = (args: string[], path: string, status = 409, message = NOT_ENABLED): CommandFlow => ({
  args,
  variants: [
    { label: "Works" },
    { label: "API error", scenario: refused("GET", path, status, message), note: ERROR_NOTE },
  ],
});

/** A change: it asks first; a yes sends the request, which the API accepts or refuses. */
const mutation = (args: string[], method: string, path: string, message: string): CommandFlow => ({
  args,
  variants: [
    { label: "Confirmed", keys: ["y"], note: ASK_NOTE },
    { label: "Cancelled", keys: ["n"] },
    {
      label: "API refuses",
      keys: ["y"],
      scenario: refused(method, path, 409, message),
      note: ERROR_NOTE,
    },
    { label: "Agent", agent: true, note: AGENT_NOTE },
  ],
});

/* ---------- every other command that asks before it acts ---------- */

const P = `/v1/projects/${REF}`;
const SELECT_NOTE = "a list to pick from when the argument is left out";
const TYPED_NOTE = "typing the name back is a stronger brake than y";
const DOWN = "\x1b[B";
const ENTER = "\r";

interface ConsentOptions {
  readonly name?: string;
  /** Why the question matters for this command. */
  readonly note?: string;
  /** Outcomes only this command has, such as picking from a list. */
  readonly extra?: ReadonlyArray<Variant>;
  /** Keys typed before the yes, for prompts that come first (a password). */
  readonly before?: ReadonlyArray<string>;
  readonly remote?: boolean;
  readonly routes?: CommandFlow["routes"];
  readonly files?: CommandFlow["files"];
  readonly status?: number;
}

/** A hosted change: it asks first; a yes sends the request, which the API accepts or refuses. */
const consent = (
  args: string[],
  method: string,
  path: string,
  message: string,
  options: ConsentOptions = {},
): CommandFlow => {
  const before = options.before ?? [];
  return {
    ...(options.name ? { name: options.name } : {}),
    args,
    ...(options.remote === undefined ? {} : { remote: options.remote }),
    ...(options.routes ? { routes: options.routes } : {}),
    ...(options.files ? { files: options.files } : {}),
    variants: [
      { label: "Confirmed", keys: [...before, "y"], note: options.note ?? ASK_NOTE },
      { label: "Cancelled", keys: [...before, "n"], note: "a no changes nothing, and says so" },
      {
        label: "API refuses",
        keys: [...before, "y"],
        scenario: { faults: [{ method, path, status: options.status ?? 409, message }] },
        note: ERROR_NOTE,
      },
      ...(options.extra ?? []),
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  };
};

const SAML_METADATA = `<?xml version="1.0"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.com/saml">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso"/>
  </IDPSSODescriptor>
</EntityDescriptor>
`;
const ORGS: readonly [number, unknown] = [
  200,
  [
    { id: "acme", slug: "acme", name: "Acme" },
    { id: "personal", slug: "personal", name: "Personal" },
  ],
];
const PROJECTS: readonly [number, unknown] = [
  200,
  [
    {
      id: REF,
      ref: REF,
      name: "shop-prod",
      organization_id: "acme",
      organization_slug: "acme",
      region: "us-east-1",
      status: "ACTIVE_HEALTHY",
      database: {
        host: `db.${REF}.example.invalid`,
        version: "17.6.1.111",
        postgres_engine: "17",
        release_channel: "ga",
      },
      created_at: OBSERVED,
    },
    {
      id: "qrstuvwxyzabcdefghij",
      ref: "qrstuvwxyzabcdefghij",
      name: "shop-staging",
      organization_id: "acme",
      organization_slug: "acme",
      region: "eu-west-1",
      status: "ACTIVE_HEALTHY",
      database: {
        host: "db.qrstuvwxyzabcdefghij.example.invalid",
        version: "17.6.1.111",
        postgres_engine: "17",
        release_channel: "ga",
      },
      created_at: OBSERVED,
    },
  ],
];

const branch = (name: string, ref: string, extra: Record<string, unknown> = {}) => ({
  id: UUID,
  name,
  project_ref: ref,
  parent_project_ref: REF,
  is_default: false,
  git_branch: name,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: OBSERVED,
  updated_at: OBSERVED,
  with_data: false,
  ...extra,
});
const BRANCHES: readonly [number, unknown] = [
  200,
  [
    branch("main", REF, { is_default: true, persistent: true }),
    branch("my-branch", "bbbbbbbbbbbbbbbbbbbb"),
    branch("feature-checkout", "cccccccccccccccccccc"),
  ],
];

const MIGRATION = `create table public.orders (
  id bigint generated always as identity primary key,
  total numeric not null
);
`;
const PROJECT_FILES = {
  "supabase/config.toml": 'project_id = "my-app"\n',
  "supabase/migrations/20261201000000_create_orders.sql": MIGRATION,
};

const CONFIG_TOML = `project_id = "my-app"

[api]
enabled = true
schemas = ["public", "graphql_public"]
extra_search_path = ["public", "extensions"]
max_rows = 1000

[db.settings]
max_connections = 100
statement_timeout = "8s"
shared_buffers = "256MB"
effective_cache_size = "768MB"

[db.network_restrictions]
enabled = true
allowed_cidrs = ["0.0.0.0/0"]
allowed_cidrs_v6 = ["::/0"]

[db.ssl_enforcement]
enabled = true

[auth]
enabled = true
site_url = "https://example.com"
additional_redirect_urls = ["https://example.com/callback"]
jwt_expiry = 3600
enable_signup = true
enable_anonymous_sign_ins = false
minimum_password_length = 8

[storage]
enabled = true
file_size_limit = "50MiB"

[experimental.webhooks]
enabled = true
`;

/** Two local signing keys, so `gen bearer-jwt` has a choice to offer. */
const signingKey = (kid: string) => ({
  ...generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }),
  kid,
  alg: "ES256",
  use: "sig",
  key_ops: ["sign", "verify"],
});
const SIGNING_KEYS = JSON.stringify(
  [signingKey("current-key"), signingKey("standby-key")],
  null,
  2,
);

const PROMPTING: ReadonlyArray<CommandFlow> = [
  {
    args: ["gen", "bearer-jwt", "--role", "authenticated"],
    remote: false,
    files: {
      "supabase/config.toml":
        'project_id = "my-app"\n\n[auth]\nsigning_keys_path = "./signing_keys.json"\n',
      "supabase/signing_keys.json": SIGNING_KEYS,
    },
    variants: [
      { label: "Picks the first key", keys: [ENTER], note: "the keys come from config, by kid" },
      {
        label: "Picks another key",
        keys: [`${DOWN}${ENTER}`],
        note: "the chosen kid is echoed, so the token can be traced",
      },
      {
        label: "Agent",
        agent: true,
        note: "with no one to pick, it takes the first key",
      },
    ],
  },
  consent(["config", "push"], "PATCH", `${P}/config/auth`, "site_url must be an absolute URL.", {
    status: 400,
    files: { "supabase/config.toml": CONFIG_TOML },
    note: "shows each setting it will change on the project before asking",
  }),
  {
    args: ["link"],
    remote: false,
    files: { "supabase/config.toml": 'project_id = "my-app"\n' },
    routes: { "GET /v1/projects": PROJECTS },
    variants: [
      {
        label: "Picks from a list",
        keys: [ENTER],
        note: SELECT_NOTE,
      },
      { label: "Agent", agent: true, note: "with no one to pick, says which flag to pass" },
    ],
  },
  {
    name: "compute delete",
    args: ["compute", "delete", "api"],
    routes: {
      [`GET /v2/projects/${REF}/compute/api`]: [
        200,
        {
          data: {
            type: "project_compute_instance",
            id: "api",
            attributes: {
              spec: { runtime: "node", size: "2gb-1vcpu", exposure: "public", instances: 3 },
              build_state: "active",
              secret_generation: "gen-1",
              instances: { declared: 3, live: 3, ready: 3, stale: 0 },
            },
          },
        },
      ],
      [`DELETE /v2/projects/${REF}/compute/api`]: [204, null],
    },
    files: {
      "supabase/config.toml": 'project_id = "my-app"\n\n[experimental.compute]\nenabled = true\n',
    },
    variants: [
      { label: "Types the name", keys: [`api${ENTER}`], note: TYPED_NOTE },
      {
        label: "Types it wrong",
        keys: [`apu${ENTER}`],
        cancels: true,
        note: "a near miss is a no",
      },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  {
    args: ["db", "push", `--remote=${DB_URL}`],
    remote: false,
    env: { PGSSLMODE: "disable" },
    files: PROJECT_FILES,
    variants: [
      { label: "Confirmed", keys: ["y"], note: "lists the migrations it will apply before asking" },
      { label: "Cancelled", keys: ["n"], note: "a no changes nothing, and says so" },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  {
    args: ["db", "reset", `--remote=${DB_URL}`],
    remote: false,
    env: { PGSSLMODE: "disable" },
    files: PROJECT_FILES,
    variants: [
      { label: "Confirmed", keys: ["y"], note: "spells out what is dropped: every user schema" },
      { label: "Cancelled", keys: ["n"], note: "a no changes nothing, and says so" },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  consent(
    ["backups", "restore", "-t", "1797150000"],
    "POST",
    `${P}/database/backups/restore-pitr`,
    "Point-in-time recovery is not enabled for this project.",
    { note: "names the restore point in the question itself" },
  ),
  consent(
    ["branches", "create", "my-branch"],
    "POST",
    `${P}/branches`,
    "A branch named my-branch already exists.",
    {
      name: "branches create",
      note: "shows the branch and its parent project before asking",
    },
  ),
  consent(
    ["branches", "delete", "my-branch"],
    "DELETE",
    "/v1/branches/*",
    "Branch my-branch cannot be deleted while it is being created.",
    {
      name: "branches delete",
      extra: [
        {
          label: "Picks from a list",
          args: ["branches", "delete"],
          keys: [`${DOWN}${ENTER}`, "y"],
          note: SELECT_NOTE,
        },
      ],
    },
  ),
  consent(
    ["branches", "disable"],
    "DELETE",
    `${P}/branches`,
    "Preview branching is already disabled for this project.",
    { note: "names the project whose branching is turned off" },
  ),
  consent(
    ["branches", "pause", "my-branch"],
    "POST",
    "/v1/projects/*/pause",
    "Branch my-branch is already paused.",
    { name: "branches pause" },
  ),
  consent(
    ["branches", "unpause", "my-branch"],
    "POST",
    "/v1/projects/*/restore",
    "Branch my-branch is not paused.",
    { name: "branches unpause" },
  ),
  consent(
    ["branches", "update", "my-branch", "--name", "renamed-branch"],
    "PATCH",
    "/v1/branches/*",
    "A branch named renamed-branch already exists.",
    { name: "branches update", note: "reflects the change back so the user can confirm it" },
  ),
  {
    args: ["domains", "create", "--custom-hostname", "auth.example.com"],
    variants: [
      {
        label: "DNS not ready",
        note: "checks the CNAME before asking, so a yes is never wasted",
      },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  consent(
    ["domains", "activate"],
    "POST",
    `${P}/custom-hostname/activate`,
    "The custom hostname has not been verified yet.",
  ),
  consent(
    ["domains", "delete"],
    "DELETE",
    `${P}/custom-hostname`,
    "No custom hostname is configured for this project.",
    { status: 404 },
  ),
  consent(
    ["encryption", "update-root-key"],
    "PUT",
    `${P}/pgsodium`,
    "The root key cannot be changed while the project is restoring.",
    {
      before: [`s3cret-root-key${ENTER}`],
      note: "the key is typed hidden, then the change is confirmed",
    },
  ),
  consent(
    ["functions", "delete", "hello-world"],
    "DELETE",
    `${P}/functions/hello-world`,
    "Function hello-world does not exist.",
    { name: "functions delete", status: 404 },
  ),
  consent(
    ["network-bans", "remove", "--experimental", "--db-unban-ip", "1.2.3.4"],
    "DELETE",
    `${P}/network-bans`,
    "1.2.3.4 is not banned.",
    { status: 400 },
  ),
  consent(
    ["network-restrictions", "update", "--experimental", "--db-allow-cidr", "203.0.113.0/24"],
    "POST",
    `${P}/network-restrictions/apply`,
    "Network restrictions are not available on this plan.",
    { status: 400, note: "shows the new allow list in full: the old one is replaced" },
  ),
  consent(
    ["orgs", "create", "Acme"],
    "POST",
    "/v1/organizations",
    "An organization named Acme already exists.",
    { name: "orgs create", remote: false, status: 400 },
  ),
  consent(
    ["postgres-config", "update", "--experimental", "--config", "max_connections=200"],
    "PUT",
    `${P}/config/database/postgres`,
    "max_connections must be at most 120 on this compute size.",
    { status: 400, note: "reflects each setting back before asking" },
  ),
  consent(
    ["postgres-config", "delete", "--experimental", "--config", "max_connections"],
    "PUT",
    `${P}/config/database/postgres`,
    "The Postgres config cannot be changed while the project is restoring.",
  ),
  consent(
    [
      "projects",
      "create",
      "my-project",
      "--org-id",
      "acme",
      "--region",
      "us-east-1",
      "--db-password",
      "correct-horse-battery",
    ],
    "POST",
    "/v1/projects",
    "Organization acme has reached its free project limit.",
    {
      name: "projects create",
      remote: false,
      status: 400,
      routes: { "GET /v1/organizations": ORGS },
      note: "names the project and organisation before asking",
      extra: [
        {
          label: "Answers every question",
          args: ["projects", "create"],
          keys: [`my-project${ENTER}`, ENTER, `${DOWN}${ENTER}`, ENTER, "y"],
          note: "each question in turn: name, organisation, region, password",
        },
      ],
    },
  ),
  consent(["projects", "delete", REF], "DELETE", P, "Project shop-prod has active branches.", {
    name: "projects delete",
    remote: false,
    routes: { "GET /v1/projects": PROJECTS },
    note: "says it is irreversible before asking",
    extra: [
      {
        label: "Picks from a list",
        args: ["projects", "delete"],
        keys: [ENTER, "y"],
        note: SELECT_NOTE,
      },
    ],
  }),
  consent(
    ["secrets", "set", "STRIPE_KEY=sk_test_123"],
    "POST",
    `${P}/secrets`,
    "Secret names must not start with SUPABASE_.",
    { name: "secrets set", status: 400, note: "lists the names being set, never the values" },
  ),
  consent(
    ["secrets", "unset", "STRIPE_KEY"],
    "DELETE",
    `${P}/secrets`,
    "Secret STRIPE_KEY does not exist.",
    { name: "secrets unset", status: 404 },
  ),
  consent(
    ["ssl-enforcement", "update", "--experimental", "--enable-db-ssl-enforcement"],
    "PUT",
    `${P}/ssl-enforcement`,
    "SSL enforcement cannot be changed while the project is restoring.",
  ),
  consent(
    ["sso", "add", "--type", "saml", "--metadata-file", "metadata.xml", "--domains", "example.com"],
    "POST",
    `${P}/config/auth/sso/providers`,
    "SAML 2.0 SSO is not enabled for this project.",
    { status: 400, files: { "metadata.xml": SAML_METADATA } },
  ),
  consent(
    ["sso", "remove", UUID],
    "DELETE",
    `${P}/config/auth/sso/providers/*`,
    "No SSO provider with this id exists.",
    { name: "sso remove", status: 404 },
  ),
  consent(
    ["sso", "update", UUID, "--add-domains", "example.org"],
    "PUT",
    `${P}/config/auth/sso/providers/*`,
    "example.org is already used by another SSO provider.",
    { name: "sso update", status: 400 },
  ),
  consent(
    ["vanity-subdomains", "activate", "--experimental", "--desired-subdomain", "acme"],
    "POST",
    `${P}/vanity-subdomain/activate`,
    "The subdomain acme is already taken.",
    { status: 400 },
  ),
  consent(
    ["vanity-subdomains", "delete", "--experimental"],
    "DELETE",
    `${P}/vanity-subdomain`,
    "No vanity subdomain is configured for this project.",
    { status: 404 },
  ),
  {
    args: ["logout"],
    remote: false,
    homeFiles: { ".supabase/access-token": TOKEN },
    variants: [
      { label: "Confirmed", keys: ["y"], note: "says what is removed before asking" },
      { label: "Cancelled", keys: ["n"], note: "a no changes nothing, and says so" },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
];

const COMMANDS: ReadonlyArray<CommandFlow> = [
  {
    args: ["warehouse", "status"],
    variants: [
      { label: "Turned on" },
      { label: "Turned off", scenario: { enabled: false } },
      {
        label: "API error",
        scenario: refused(
          "GET",
          "/status",
          403,
          "This token cannot read Warehouse status for this project.",
        ),
        note: ERROR_NOTE,
      },
    ],
  },
  read(["warehouse", "connection"], "/connection"),
  {
    args: ["warehouse", "enable", "--schema", "public", "--wait"],
    variants: [
      {
        label: "Setup succeeds",
        keys: ["y"],
        note: "waits until setup is done, so 'on' really means on",
      },
      {
        label: "Setup fails",
        keys: ["y"],
        scenario: { setup: "failed" },
        note: "the wait ends with the reason, not just a failed status",
      },
      { label: "Cancelled", keys: ["n"], note: "a no changes nothing" },
      {
        label: "API refuses",
        keys: ["y"],
        scenario: refused(
          "POST",
          "/enable",
          409,
          "A different table selection already exists for this project.",
        ),
        note: ERROR_NOTE,
      },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  {
    args: ["warehouse", "disable", "--wait"],
    variants: [
      {
        label: "Cleanup finishes",
        keys: ["y"],
        scenario: { teardown: "disabled" },
        note: "the long description is shown first: this one is hard to undo",
      },
      {
        label: "Cleanup fails",
        keys: ["y"],
        scenario: { teardown: "deletion_failed" },
        note: "partial cleanup is said out loud, with how to retry",
      },
      { label: "Cancelled", keys: ["n"] },
      { label: "Agent", agent: true, note: AGENT_NOTE },
    ],
  },
  read(["warehouse", "tables", "list"], "/tables"),
  read(
    ["warehouse", "tables", "get", "16385"],
    "/tables/16385",
    404,
    "Table 16385 is not replicated.",
  ),
  read(
    ["warehouse", "tables", "layout", "get", "16385"],
    "/tables/16385/layout",
    404,
    "Table 16385 is not replicated.",
  ),
  mutation(
    [
      "warehouse",
      "tables",
      "layout",
      "update",
      "16385",
      "--partition-by",
      '[{"column":"account_id","transform":{"kind":"bucket","count":16}}]',
    ],
    "PATCH",
    "/tables/16385/layout",
    "Layout updates are not available while the pipeline is stopped.",
  ),
  mutation(
    ["warehouse", "replication", "add", "--schema", "public", "--table", "customers"],
    "POST",
    "/replication/add",
    "Table public.customers has no primary key.",
  ),
  mutation(
    ["warehouse", "replication", "remove", "--schema", "public", "--table", "customers"],
    "POST",
    "/replication/remove",
    "Table public.customers is not replicated.",
  ),
  mutation(
    ["warehouse", "replication", "restart"],
    "POST",
    "/replication/restart",
    "The pipeline is already restarting.",
  ),
  mutation(
    ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders"],
    "POST",
    "/replication/resync",
    "Initial sync is disabled for public.orders.",
  ),
  read(["warehouse", "inspect", "capacity", "--since", "30m"], "/capacity"),
  read(["warehouse", "inspect", "ingestion-stats", "--since", "30m"], "/ingestion-stats"),
  read(["warehouse", "inspect", "query-stats", "--since", "30m"], "/query-stats"),
  read(["warehouse", "inspect", "storage-stats", "--since", "30m"], "/storage-stats"),
  {
    args: ["warehouse", "teardowns", "get"],
    variants: [
      { label: "Cleanup finished", scenario: { teardown: "disabled" } },
      { label: "No cleanup yet", note: ERROR_NOTE },
    ],
  },
  ...PROMPTING,
];

/* ---------- capture ---------- */

const recordsDir = process.argv[2];
if (!recordsDir) {
  console.error("usage: bun scripts/gallery-flows.ts <records-dir> [command prefix]");
  process.exit(1);
}
const only = process.argv.slice(3).join(" ");

/** The command's name: its words up to the first flag or argument. */
const commandOf = (flow: CommandFlow) => {
  if (flow.name) return flow.name;
  const first = flow.args.findIndex((a) => a.startsWith("-") || /^\d/.test(a));
  return (first === -1 ? flow.args : flow.args.slice(0, first)).join(" ");
};

const CANCEL_KEYS = new Set(["n", "\x03", "\x1b"]);

mkdirSync(join(recordsDir, "flows"), { recursive: true });
for (const flow of COMMANDS) {
  const command = commandOf(flow);
  if (only && !command.startsWith(only)) continue;
  missing.clear();
  const variants = [];
  for (const variant of flow.variants) {
    const fresh = (): Scenario => ({
      ...DEFAULT_SCENARIO,
      ...variant.scenario,
      routes: { ...flow.routes, ...variant.scenario?.routes },
    });
    let runs: Record<string, RunResult>;
    if (variant.agent) {
      scenario = fresh();
      runs = { agent: await runAsAgent(flow, variant) };
    } else {
      runs = {};
      for (const look of LOOKS) {
        scenario = fresh();
        runs[look.key] = await runInTerminal(flow, variant, look.env);
      }
    }
    const first = runs["agent"] ?? runs["tty"]!;
    const cancelled =
      variant.cancels === true || (variant.keys?.some((k) => CANCEL_KEYS.has(k)) ?? false);
    const ending =
      first.exitCode === 0
        ? "done"
        : cancelled
          ? "cancelled"
          : variant.agent
            ? "blocked"
            : "failed";
    console.log(`${command} · ${variant.label}: ${ending}`);
    variants.push({
      label: variant.label,
      ...(variant.args ? { args: ["supabase", ...argsOf(flow, variant)] } : {}),
      note: variant.note ?? null,
      keys: variant.keys ?? [],
      ending,
      ...runs,
    });
  }
  for (const request of missing) console.warn(`  ${command}: no fake response for ${request}`);
  writeFileSync(
    join(recordsDir, "flows", `${command.replace(/ /g, "-")}.json`),
    JSON.stringify(
      {
        command,
        args: ["supabase", ...argsOf(flow, { label: "" })],
        variants,
      },
      null,
      2,
    ),
  );
}
void server.stop(true);
pg.stop();
console.log(`wrote flows to ${join(recordsDir, "flows")}`);
