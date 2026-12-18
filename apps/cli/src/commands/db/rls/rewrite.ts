import { Effect } from "effect";
import type { Inventory, Operation, Table } from "./catalog.ts";
import type { Postgres } from "./postgres.ts";
import { field, policyPhases, value, type Node } from "./policy.ts";

export type PolicyProgram = Partial<
  Record<Operation, Partial<Record<"using" | "check", readonly number[]>>>
>;

const operations = ["select", "insert", "update", "delete"] as const;
const policyCommands: Record<string, string> = {
  "*": "ALL",
  r: "SELECT",
  a: "INSERT",
  w: "UPDATE",
  d: "DELETE",
};

function markerIndexes(
  root: Node | undefined,
  phase: "using" | "check",
  policies: Table["policies"],
) {
  if (!root || root.tag !== "QUERY" || value(root, "hasRowSecurity") !== "true") return undefined;
  const range = root.fields.get(":rtable")?.[0];
  if (!range || range.tag !== "RANGETBLENTRY") return undefined;
  const quals = range.fields.get(":securityQuals") ?? [];
  const checks = root.fields.get(":withCheckOptions") ?? [];
  const nodes = phase === "using" ? quals : checks.map((n) => field(n, "qual"));
  const markers = new Set<number>();
  if (
    nodes.length === 1 &&
    nodes[0]?.tag === "CONST" &&
    value(nodes[0], "consttype") === "16" &&
    value(nodes[0], "constisnull") === "false" &&
    nodes[0].fields
      .get(":constvalue")
      ?.map((b) => b.tag)
      .join(",") === "1,0,0,0,0"
  )
    return markers;
  function marker(n: Node | undefined): boolean {
    if (!n) return false;
    if (n.tag === "VAR") {
      if (
        value(n, "varno") !== "1" ||
        value(n, "varlevelsup") !== "0" ||
        value(n, "vartype") !== "16"
      )
        return false;
      const att = Number(value(n, "varattno"));
      if (!Number.isSafeInteger(att) || att < 2) return false;
      markers.add(att);
      return true;
    }
    return false;
  }
  let permissiveGroups = 0;
  function group(n: Node | undefined) {
    if (n?.tag === "VAR") {
      if (!marker(n)) return false;
      const index = Math.floor((Number(value(n, "varattno")) - 2) / 2);
      if (policies[index]?.permissive) permissiveGroups++;
      return true;
    }
    if (n?.tag !== "BOOLEXPR" || value(n, "boolop") !== "or") return false;
    const args = n.fields.get(":args") ?? [];
    if (!args.length || !args.every(marker)) return false;
    if (
      args.some((arg) => {
        const index = Math.floor((Number(value(arg, "varattno")) - 2) / 2);
        return policies[index]?.permissive !== true;
      })
    )
      return false;
    permissiveGroups++;
    return true;
  }
  if (!nodes.length) return undefined;
  if (!nodes.every(group) || permissiveGroups !== 1) return undefined;
  return markers;
}

export const rewritePolicies = Effect.fn("DbRls.rewritePolicies")(function* (
  db: Inventory,
  pg: Postgres | undefined,
) {
  if (!pg)
    return {
      ...db,
      tables: db.tables.map((t) => ({ ...t, program: undefined })),
    };
  const shapes = new Map<string, Table>();
  const shapeKey = (t: Table) =>
    JSON.stringify(
      t.policies.map((p) => [p.command, p.permissive, p.using !== null, p.check !== null]),
    );
  for (const t of db.tables) if (t.policies.length) shapes.set(shapeKey(t), t);
  const programs = new Map<string, PolicyProgram | undefined>();
  yield* Effect.annotateCurrentSpan({ "rls.policy_shapes": Math.min(shapes.size, 256) });
  for (const [shape, t] of [...shapes].slice(0, 256)) {
    const count = t.policies.length;
    if (count > 128 || t.policies.some((p) => !policyCommands[p.command])) {
      programs.set(shape, undefined);
      continue;
    }
    const cols = ["filler", ...t.policies.flatMap((_, i) => [`u${i}`, `c${i}`])];
    const role = "rls_probe_role";
    const relation = "rls_probe_table";
    const ddl = [
      "BEGIN",
      `CREATE ROLE ${role}`,
      `CREATE TABLE ${relation} (${cols.map((c) => `${c} boolean`).join(",")})`,
      `ALTER TABLE ${relation} ENABLE ROW LEVEL SECURITY`,
      ...t.policies.map((p, i) => {
        const parts = [`CREATE POLICY p${i} ON ${relation}`];
        if (!p.permissive) parts.push("AS RESTRICTIVE");
        const command = policyCommands[p.command];
        if (!command) return "INVALID POLICY COMMAND";
        if (command !== "ALL") parts.push(`FOR ${command}`);
        parts.push(`TO ${role}`);
        if (p.using !== null) parts.push(`USING (u${i})`);
        if (p.check !== null) parts.push(`WITH CHECK (c${i})`);
        return parts.join(" ");
      }),
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${relation} TO ${role}`,
      `SET ROLE ${role}`,
    ];
    if (!(yield* pg.exec(ddl.join(";\n")))) {
      yield* pg.exec("ROLLBACK");
      programs.set(shape, undefined);
      continue;
    }
    let program: PolicyProgram = {};
    for (const op of operations) {
      const statement =
        op === "select"
          ? `SELECT 1 FROM ${relation}`
          : op === "insert"
            ? `INSERT INTO ${relation} (filler) VALUES (TRUE)`
            : op === "update"
              ? `UPDATE ${relation} SET filler = TRUE`
              : `DELETE FROM ${relation}`;
      const rewritten = yield* pg.rewrite(statement);
      let opValid = true;
      let opProgram: PolicyProgram[typeof op] = {};
      for (const phase of policyPhases(op)) {
        const observed = markerIndexes(rewritten, phase, t.policies);
        if (!observed) {
          opValid = false;
          break;
        }
        if (
          [...observed].some((att) => {
            const index = Math.floor((att - 2) / 2);
            const markerPhase = (att - 2) % 2 === 0 ? "using" : "check";
            return index < 0 || index >= count || (phase === "using" && markerPhase !== "using");
          })
        ) {
          opValid = false;
          break;
        }
        opProgram = { ...opProgram, [phase]: [...observed] };
      }
      if (opValid) program = { ...program, [op]: opProgram };
    }
    yield* pg.exec("ROLLBACK");
    programs.set(shape, program);
  }
  return {
    ...db,
    tables: db.tables.map((t) => ({ ...t, program: programs.get(shapeKey(t)) })),
  };
});
