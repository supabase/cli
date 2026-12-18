import { Effect, Stream } from "effect";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { collectText } from "../../../command-internal/container-cli.ts";
import type { CheckResult } from "./analyze.ts";
import type { Table } from "./catalog.ts";
import type { Predicate, Truth } from "./predicate.ts";

export interface ReadCase {
  table: Table;
  gate: Predicate;
  expected: Predicate;
  values: ReadonlyMap<number, Truth>;
  anonymous: boolean;
}

const subject = "'00000000-0000-4000-8000-000000000001'::uuid";
const other = "'00000000-0000-4000-8000-000000000002'::uuid";

// The container receives only generated identifiers, built-in types and synthetic constants.
function render(p: Predicate, anonymous: boolean): string {
  const sub = (arg: Predicate): string => render(arg, anonymous);
  switch (p.kind) {
    case "constant":
      return String(p.value);
    case "boolean":
      return `c${p.column.num}`;
    case "null_column":
      return `(c${p.column.num} is null)`;
    case "subject":
      return `(c${p.column.num} = ${anonymous ? "null::uuid" : subject})`;
    case "role":
      return `(c${p.column.num} = 'reader'::name)`;
    case "not":
      return `(not ${sub(p.arg)})`;
    case "is":
      return `(${sub(p.arg)} is ${p.value})`;
    case "case":
      return `(case when ${sub(p.test)} then ${sub(p.yes)} else ${sub(p.no)} end)`;
    case "coalesce":
      return `coalesce(${p.terms.map(sub).join(", ")})`;
    case "and":
    case "or":
      return p.terms.length
        ? `(${p.terms.map(sub).join(` ${p.kind} `)})`
        : String(p.kind === "and");
  }
}

function usesSubject(p: Predicate): boolean {
  switch (p.kind) {
    case "case":
      return [p.test, p.yes, p.no].some(usesSubject);
    case "and":
    case "or":
    case "coalesce":
      return p.terms.some(usesSubject);
    case "is":
    case "not":
      return usesSubject(p.arg);
    default:
      return p.kind === "subject";
  }
}

function fixture({ table, gate, expected, values, anonymous }: ReadCase, index: number) {
  if (table.complex || table.kind !== "r") return undefined;
  if (!table.canCallUid && usesSubject(gate)) return undefined;
  const using = render(gate, anonymous);
  const columns = [];
  const row = [];
  const grants = [];
  for (const c of table.columns) {
    const v = values.get(c.num);
    if ((v === null && c.required) || !Number.isSafeInteger(c.num) || c.num < 1) return undefined;
    const type =
      c.type === 2950
        ? "uuid"
        : c.type === 19
          ? "name"
          : c.type === 16
            ? "boolean"
            : c.type === 25
              ? "text"
              : undefined;
    if (!type) return undefined;
    columns.push(`c${c.num} ${type}${c.required ? " not null" : ""}`);
    if (c.select) grants.push(`c${c.num}`);
    row.push(
      v === null
        ? "null"
        : type === "uuid"
          ? v
            ? subject
            : other
          : type === "name"
            ? v
              ? "'reader'"
              : "'other'"
            : type === "boolean"
              ? String(v === true)
              : "'sample'",
    );
  }
  if (!grants.length) return undefined;
  return `
begin;
create table sample (${columns.join(",")});
insert into sample values (${row.join(",")});
alter table sample enable row level security;
create policy read_rule on sample for select to reader using (${using});
grant select (${grants.join(",")}) on sample to reader;
select 'outside-${index}' from sample where (${render(expected, anonymous)}) is not true;
set local role reader;
select 'read-${index}' from (select ${grants.join(",")} from sample) s;
rollback;`;
}

const docker = Effect.fn("DbRls.docker")(function* (args: string[], input?: string) {
  const spawner = yield* ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("docker", args, {
          stdin: input ? Stream.make(new TextEncoder().encode(input)) : "ignore",
          stdout: "pipe",
          stderr: "ignore",
        }),
      );
      const [exit, output] = yield* Effect.all([child.exitCode, collectText(child.stdout)], {
        concurrency: "unbounded",
      });
      yield* Effect.annotateCurrentSpan({ "process.exit.code": Number(exit) });
      return exit === 0 ? output.trim() : "";
    }),
  );
});

const run = Effect.fn("DbRls.runFixtures")(function* (sql: string) {
  const endpoint = yield* docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  if (!/^(unix|npipe):\/\/\/[^\r\n]+$/.test(endpoint)) return "";
  return yield* docker(
    [
      "--host",
      endpoint,
      "run",
      "--pull=never",
      "--rm",
      "-i",
      "--network=none",
      "--user=postgres",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/var/lib/postgresql/data:rw,nosuid,nodev,noexec,size=320m,mode=1777",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777",
      "--memory=768m",
      "--cpus=2",
      "--pids-limit=128",
      "--entrypoint",
      "/bin/sh",
      "postgres:17-alpine",
      "-eu",
      "-c",
      `
export PGDATA=/var/lib/postgresql/data/check PGHOST=/tmp LC_ALL=C
initdb --no-locale --encoding=UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -l /tmp/log -o "-k /tmp -c listen_addresses= -c jit=off" -w start >/dev/null
psql -X -qAt -v ON_ERROR_STOP=1 -d postgres
pg_ctl -m fast -w stop >/dev/null`,
    ],
    sql,
  );
});

export const reproduceReads = Effect.fn("DbRls.reproduce")(function* (
  cases: ReadonlyMap<CheckResult, ReadCase>,
  version: number,
) {
  const scripts = [...cases.values()].map((c, i) => (i < 32 ? fixture(c, i) : undefined));
  const output = scripts.some(Boolean)
    ? yield* run(["show server_version_num;", "create role reader;", ...scripts].join("\n")).pipe(
        Effect.timeout("30 seconds"),
        Effect.orElseSucceed(() => ""),
      )
    : "";
  const [server, ...rows] = output.split(/\r?\n/);
  for (const [index, result] of [...cases.keys()].entries()) {
    if (
      !scripts[index] ||
      !server ||
      Number(server) !== version ||
      !rows.includes(`outside-${index}`) ||
      !rows.includes(`read-${index}`)
    ) {
      result.evidence.push({
        kind: "confirmation_unknown",
        condition: !scripts[index]
          ? index >= 32
            ? "fixture_limit"
            : "unsupported_fixture"
          : !server
            ? "docker_or_image_unavailable"
            : Number(server) !== version
              ? "postgres_version_mismatch"
              : "read_unconfirmed",
      });
      continue;
    }
    // The fixture uses the analyzer's translation, so it cannot validate that translation.
    result.evidence.push({ kind: "model_example", condition: "synthetic_read" });
  }
});
