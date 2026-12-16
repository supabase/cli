/* oxlint-disable effecttsgo/global-console, effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/process-env, effecttsgo/new-promise, effecttsgo/global-timers -- standalone Bun dev script for the output gallery, not CLI runtime code */
/* Captures whole command journeys for the gallery: each step runs in a terminal against a fake
   Management API that keeps state between steps, prompts are answered by key presses, and a step
   with several answers forks the journey. Writes one flow record per journey into <records-dir>/flows.
   Usage: bun scripts/gallery-flows.ts <records-dir> */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const GALLERY_COLUMNS = Number(process.env["GALLERY_COLUMNS"]) || 160;
const REF = "abcdefghijklmnopqrst";
const CLI_MAIN = resolve(import.meta.dir, "../../cli/src/main.ts");

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  /** The screen as it stood when each prompt was answered. */
  prompts: string[];
}

/** A failure the fake API returns for one request during one step. */
interface Fault {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}

/** One command in a journey. `answers` are typed, in order, each once its prompt text appears. */
interface Step {
  readonly id: string;
  readonly caption: string;
  readonly args: ReadonlyArray<string>;
  readonly answers?: ReadonlyArray<{ readonly when: string; readonly keys: string }>;
  readonly fault?: Fault;
  /** What follows: one step, or a fork of labelled alternatives that each start a branch. */
  readonly next?: Step | ReadonlyArray<{ readonly choice: string; readonly step: Step }>;
  /** How the step ends the journey, when it does. */
  readonly ending?: "done" | "cancelled" | "failed";
}

/* ---------- fake Warehouse API ---------- */

interface WarehouseState {
  enabled: boolean;
  setupReads: number;
  replicated: string[];
  teardownReads: number;
  tearingDown: boolean;
}

const SELECTION = "ab".repeat(32);
const TEARDOWN = "7579647f-2cdc-466c-982e-425958a2f985";
const OBSERVED = "2026-12-13T10:00:00Z";
let state: WarehouseState = {
  enabled: false,
  setupReads: 0,
  replicated: [],
  teardownReads: 0,
  tearingDown: false,
};
let fault: Fault | undefined;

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
    attributes: state.enabled
      ? {
          enabled: true,
          status: "ready",
          configured_readiness: "ready",
          query_connectivity: "not_checked",
          observed_at: OBSERVED,
          tables: {
            status: "available",
            counts: { following_wal: 1 + state.replicated.length, error: 0 },
            items: [
              {
                id: 16385,
                schema: "public",
                name: "orders",
                replication_state: "following_wal",
                sync_lag: 120,
              },
              ...state.replicated.map((name, i) => ({
                id: 16402 + i,
                schema: "public",
                name,
                replication_state: "copying_table",
                sync_lag: null,
              })),
            ],
          },
          replication: { status: "running", apply_lag: 120 },
          capabilities: {
            replication_add: true,
            replication_remove: true,
            table_layout_read: true,
          },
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
      setup_status: status === "succeeded" ? "complete" : "in_progress",
      steps: [
        { name: "warehouse_pipeline", status: "completed" },
        { name: "warehouse_copy", status: status === "succeeded" ? "completed" : "running" },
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
      cleanup_error: null,
    },
  },
});

function route(method: string, path: string): [number, unknown] {
  const base = `/v2/projects/${REF}/warehouse`;
  if (path === `/v1/projects/${REF}`) {
    return [
      200,
      {
        id: REF,
        ref: REF,
        name: "shop-prod",
        organization_id: "org",
        organization_slug: "acme",
        region: "us-east-1",
        status: "ACTIVE_HEALTHY",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
  }
  if (method === "GET" && path === `${base}/status`) return [200, statusBody()];
  if (method === "POST" && path === `${base}/enable`) {
    state.enabled = true;
    state.setupReads = 0;
    return [202, setupBody("pending")];
  }
  if (method === "GET" && path === `${base}/setups/current`) {
    state.setupReads += 1;
    return [200, setupBody(state.setupReads < 2 ? "pending" : "succeeded")];
  }
  if (method === "GET" && path === `${base}/tables`) {
    return [
      200,
      {
        data: [
          table(16385, "orders"),
          ...state.replicated.map((name, i) =>
            table(16402 + i, name, {
              status: "syncing",
              replication_state: "copying_table",
              lag_ms: null,
            }),
          ),
        ],
      },
    ];
  }
  const layout = path.match(new RegExp(`^${base}/tables/(\\d+)/layout$`));
  if (method === "GET" && layout) {
    return [
      200,
      {
        data: {
          id: layout[1],
          type: "warehouse_table_layout",
          attributes: {
            schema: "public",
            name: "orders",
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
      },
    ];
  }
  if (method === "POST" && path === `${base}/replication/add`) {
    state.replicated = [...state.replicated, "customers"];
    return [
      202,
      {
        data: {
          type: "warehouse_replication_change",
          id: "chg_1",
          attributes: { schema: "public", table: "customers", status: "pending" },
        },
      },
    ];
  }
  if (method === "GET" && path === `${base}/query-stats`) {
    return [
      200,
      {
        data: [
          {
            type: "warehouse_metric",
            id: "query_duration_p95",
            attributes: {
              aggregation: "p95",
              definition:
                "Executor duration through terminal outcome, including assignment wait and streaming.",
              effective: { start: 1797150000, end: 1797151800, step: 60 },
              availability: "complete",
              series: [
                {
                  labels: { method: "DoGet", status: "ok" },
                  points: Array.from({ length: 6 }, (_, i) => ({
                    timestamp: 1797151440 + i * 60,
                    value: 0.18 + i / 50,
                  })),
                },
              ],
            },
          },
        ],
      },
    ];
  }
  if (method === "DELETE" && path === base) {
    state.tearingDown = true;
    state.teardownReads = 0;
    return [202, teardownBody("disabling")];
  }
  if (method === "GET" && path === `${base}/teardowns/current`) {
    if (!state.tearingDown)
      return [404, { message: "No Warehouse teardown exists for this project." }];
    state.teardownReads += 1;
    if (state.teardownReads < 2) return [200, teardownBody("disabling")];
    state.enabled = false;
    state.replicated = [];
    return [200, teardownBody("disabled")];
  }
  return [404, { message: `No route for ${method} ${path}` }];
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (fault && fault.method === request.method && fault.path === pathname) {
      return Response.json(fault.body, { status: fault.status });
    }
    const [status, body] = route(request.method, pathname);
    return Response.json(body, { status });
  },
});

/* ---------- terminal runs ---------- */

const home = mkdtempSync(join(tmpdir(), "gallery-flows-"));
const profilePath = join(home, "profile.yaml");
writeFileSync(
  profilePath,
  `name: gallery\napi_url: "http://127.0.0.1:${server.port}"\ndashboard_url: "http://127.0.0.1:${server.port}"\nproject_host: "example.invalid"\n`,
);

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value === undefined ||
      /^(CLAUDE|AI_AGENT|CI$|NO_COLOR$|FORCE_COLOR$|TERM_PROGRAM)/.test(key)
    )
      continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    SUPABASE_ACCESS_TOKEN: `sbp_${"a".repeat(40)}`,
    SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "1",
    SUPABASE_NO_KEYRING: "1",
    SUPABASE_NO_UPDATE_NOTIFIER: "1",
    SUPABASE_TELEMETRY_DISABLED: "1",
    SUPABASE_PROFILE: profilePath,
    SUPABASE_WORKDIR: home,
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

const ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const plain = (s: string) => s.replace(ESCAPE, "");

async function runInTerminal(step: Step, env: Record<string, string>): Promise<RunResult> {
  const start = performance.now();
  const decoder = new TextDecoder();
  let output = "";
  const pending = [...(step.answers ?? [])];
  let seen = 0;
  const prompts: string[] = [];
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...step.args, `--remote=${REF}`], {
    cwd: home,
    env: { ...baseEnv(), ...env },
    terminal: {
      cols: GALLERY_COLUMNS,
      rows: 50,
      data: (terminal, chunk) => {
        output += decoder.decode(chunk, { stream: true });
        const next = pending[0];
        if (next && plain(output).indexOf(next.when, seen) !== -1) {
          seen = plain(output).length;
          pending.shift();
          // Let the prompt finish drawing before the key arrives, as a person would.
          setTimeout(() => {
            prompts.push(output);
            terminal.write(next.keys);
          }, 150);
        }
      },
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, 30_000);
  const exitCode = await proc.exited;
  clearTimeout(timer);
  proc.terminal?.close();
  if (pending.length > 0)
    console.warn(`  ${step.id}: prompt not seen: ${pending.map((a) => a.when).join(", ")}`);
  return {
    stdout: output,
    stderr: "",
    exitCode,
    durationMs: performance.now() - start,
    timedOut,
    prompts,
  };
}

interface FlowStep {
  id: string;
  parent: string | null;
  choice: string | null;
  caption: string;
  args: string[];
  keys: string[];
  ending: Step["ending"] | null;
  tty?: RunResult;
  ttyNext?: RunResult;
  ttyNextAlt?: RunResult;
}

async function capture(step: Step, parent: string | null, choice: string | null, out: FlowStep[]) {
  const before = structuredClone(state);
  const record: FlowStep = {
    id: step.id,
    parent,
    choice,
    caption: step.caption,
    args: ["supabase", ...step.args],
    keys: (step.answers ?? []).map((answer) => answer.keys),
    ending: step.ending ?? null,
  };
  let after = before;
  for (const look of LOOKS) {
    state = structuredClone(before);
    fault = step.fault;
    record[look.key] = await runInTerminal(step, look.env);
    fault = undefined;
    after = state;
  }
  console.log(
    `  ${step.id}: exit ${record.tty?.exitCode}/${record.ttyNext?.exitCode}/${record.ttyNextAlt?.exitCode}`,
  );
  out.push(record);
  if (step.next === undefined) return;
  if ("id" in step.next) {
    state = structuredClone(after);
    await capture(step.next, step.id, null, out);
    return;
  }
  for (const alt of step.next) {
    state = structuredClone(after);
    await capture(alt.step, step.id, alt.choice, out);
  }
}

/* ---------- journeys ---------- */

const yes = (when: string) => [{ when, keys: "y" }];
const no = (when: string) => [{ when, keys: "n" }];

const teardown: Step = {
  id: "disable",
  caption: "Turn Warehouse off and wait for cleanup",
  args: ["warehouse", "disable", "--wait"],
  answers: yes("?"),
  next: {
    id: "status-after",
    caption: "Check status after cleanup",
    args: ["warehouse", "status"],
    ending: "done",
  },
};

const afterReplicate: Step = {
  id: "layout",
  caption: "Read the saved layout of a replicated table",
  args: ["warehouse", "tables", "layout", "get", "16385"],
  next: {
    id: "query-stats",
    caption: "Inspect query latency",
    args: ["warehouse", "inspect", "query-stats", "--since", "30m"],
    next: teardown,
  },
};

const replicate: Step = {
  id: "replicate",
  caption: "Add one more table",
  args: ["warehouse", "replication", "add", "--schema", "public", "--table", "customers"],
};

const enable = (answers: Step["answers"], extra: Partial<Step>): Step => ({
  id: "enable",
  caption: "Turn Warehouse on for the public schema and wait",
  args: ["warehouse", "enable", "--schema", "public", "--wait"],
  answers,
  ...extra,
});

const warehouse: Step = {
  id: "status-before",
  caption: "Check status before turning it on",
  args: ["warehouse", "status"],
  next: [
    {
      choice: "Confirms",
      step: enable(yes("?"), {
        id: "enable-yes",
        next: {
          id: "tables",
          caption: "List the tables being copied",
          args: ["warehouse", "tables", "list"],
          next: [
            {
              choice: "Confirms",
              step: { ...replicate, id: "replicate-yes", answers: yes("?"), next: afterReplicate },
            },
            {
              choice: "Declines",
              step: { ...replicate, id: "replicate-no", answers: no("?"), ending: "cancelled" },
            },
          ],
        },
      }),
    },
    { choice: "Declines", step: enable(no("?"), { id: "enable-no", ending: "cancelled" }) },
    {
      choice: "API refuses",
      step: enable(yes("?"), {
        id: "enable-refused",
        ending: "failed",
        fault: {
          method: "POST",
          path: `/v2/projects/${REF}/warehouse/enable`,
          status: 409,
          body: { message: "A different table selection already exists for this project." },
        },
      }),
    },
  ],
};

const recordsDir = process.argv[2];
if (!recordsDir) {
  console.error("usage: bun scripts/gallery-flows.ts <records-dir>");
  process.exit(1);
}

const flows: ReadonlyArray<{ flow: string; title: string; summary: string; root: Step }> = [
  {
    flow: "warehouse",
    title: "warehouse",
    summary:
      "Generated from the Management API spec. Turn Warehouse on, look around, add a table, turn it off.",
    root: warehouse,
  },
];

mkdirSync(join(recordsDir, "flows"), { recursive: true });
for (const flow of flows) {
  console.log(`flow ${flow.flow}`);
  const steps: FlowStep[] = [];
  await capture(flow.root, null, null, steps);
  writeFileSync(
    join(recordsDir, "flows", `${flow.flow}.json`),
    JSON.stringify({ flow: flow.flow, title: flow.title, summary: flow.summary, steps }, null, 2),
  );
}
void server.stop(true);
console.log(`wrote ${flows.length} flow(s) to ${join(recordsDir, "flows")}`);
