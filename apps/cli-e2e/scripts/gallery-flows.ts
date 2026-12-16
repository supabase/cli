/* oxlint-disable effecttsgo/global-console, effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/process-env, effecttsgo/new-promise, effecttsgo/global-timers -- standalone Bun dev script for the output gallery, not CLI runtime code */
/* Captures every outcome of one command for the gallery: the command runs once per outcome against
   a fake Management API, prompts are answered by key presses, and an agent run shows what happens
   with no one to ask. Writes one flow record per command into <records-dir>/flows.
   Usage: bun scripts/gallery-flows.ts <records-dir> [command prefix] */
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
}

/** A failure the fake API returns for every matching request during one run. */
interface Fault {
  readonly method: string;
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
}

interface CommandFlow {
  readonly args: ReadonlyArray<string>;
  readonly variants: ReadonlyArray<Variant>;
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
      return [404, { message: `No route for ${method} ${path}` }];
  }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    const fault = scenario.faults.find((f) => f.method === request.method && pathname === f.path);
    if (fault) return Response.json({ message: fault.message }, { status: fault.status });
    const [status, body] = route(request.method, pathname);
    return Response.json(body, { status });
  },
});

/* ---------- runs ---------- */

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
/** Every consent prompt ends with the target project. */
const PROMPT = `${REF}?`;
const commandLine = (args: ReadonlyArray<string>) => [
  process.execPath,
  CLI_MAIN,
  ...args,
  `--remote=${REF}`,
];

async function runInTerminal(
  args: ReadonlyArray<string>,
  keys: ReadonlyArray<string>,
  env: Record<string, string>,
): Promise<RunResult> {
  const start = performance.now();
  const decoder = new TextDecoder();
  let output = "";
  const pending = [...keys];
  let seen = 0;
  const proc = Bun.spawn(commandLine(args), {
    cwd: home,
    env: { ...baseEnv(), ...env },
    terminal: {
      cols: GALLERY_COLUMNS,
      rows: 50,
      data: (terminal, chunk) => {
        output += decoder.decode(chunk, { stream: true });
        const key = pending[0];
        if (key !== undefined && plain(output).indexOf(PROMPT, seen) !== -1) {
          seen = plain(output).length;
          pending.shift();
          // Let the prompt finish drawing before the key arrives, as a person would.
          setTimeout(() => terminal.write(key), 150);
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
    console.warn(`  ${args.join(" ")}: ${pending.length} prompt(s) never appeared`);
  return { stdout: output, stderr: "", exitCode, durationMs: performance.now() - start, timedOut };
}

/** Runs the command as a coding agent would: piped, with the agent marker set. */
async function runAsAgent(args: ReadonlyArray<string>): Promise<RunResult> {
  const start = performance.now();
  const proc = Bun.spawn(commandLine(args), {
    cwd: home,
    env: { ...baseEnv(), AI_AGENT: "gallery" },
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
];

/* ---------- capture ---------- */

const recordsDir = process.argv[2];
if (!recordsDir) {
  console.error("usage: bun scripts/gallery-flows.ts <records-dir> [command prefix]");
  process.exit(1);
}
const only = process.argv.slice(3).join(" ");

mkdirSync(join(recordsDir, "flows"), { recursive: true });
for (const flow of COMMANDS) {
  const firstArg = flow.args.findIndex((a) => a.startsWith("-") || /^\d/.test(a));
  const command = (firstArg === -1 ? flow.args : flow.args.slice(0, firstArg)).join(" ");
  if (only && !command.startsWith(only)) continue;
  const variants = [];
  for (const variant of flow.variants) {
    scenario = { ...DEFAULT_SCENARIO, ...variant.scenario };
    let runs: Record<string, RunResult>;
    if (variant.agent) {
      runs = { agent: await runAsAgent(flow.args) };
    } else {
      runs = {};
      for (const look of LOOKS) {
        scenario = { ...DEFAULT_SCENARIO, ...variant.scenario };
        runs[look.key] = await runInTerminal(flow.args, variant.keys ?? [], look.env);
      }
    }
    const first = runs["agent"] ?? runs["tty"]!;
    const cancelled = variant.keys?.includes("n") ?? false;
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
      note: variant.note ?? null,
      keys: variant.keys ?? [],
      ending,
      ...runs,
    });
  }
  writeFileSync(
    join(recordsDir, "flows", `${command.replace(/ /g, "-")}.json`),
    JSON.stringify({ command, args: ["supabase", ...flow.args], variants }, null, 2),
  );
}
void server.stop(true);
console.log(`wrote flows to ${join(recordsDir, "flows")}`);
