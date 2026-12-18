import { BunServices } from "@effect/platform-bun";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";
import { snapshots } from "./snapshot.ts";
import { analyze } from "./analyze.ts";
import type { Inventory, Policy, Table } from "./catalog.ts";
import type { CheckFlags } from "./check.command.ts";
import { readIntent } from "./intent.ts";
import { openPostgres, type Postgres } from "./postgres.ts";
import { rewritePolicies } from "./rewrite.ts";

const roleMatch =
  "{OPEXPR :opno 93 :args ({VAR :varno 1 :varattno 1 :vartype 19 :varlevelsup 0} {SQLVALUEFUNCTION :op 10 :type 19})}";
const allowed = "{CONST :consttype 16 :constisnull false :constvalue 1 [ 1 0 0 0 0 0 0 0 ]}";
const published = "{VAR :varno 1 :varattno 2 :vartype 16 :varlevelsup 0}";
const mine: Policy = {
  name: "mine",
  helpers: [],
  command: "*",
  permissive: true,
  using: roleMatch,
  check: null,
};
const grants = { select: true, insert: true, update: true };
const table: Table = {
  oid: 1,
  schema: "public",
  table: "docs",
  role: "customer",
  kind: "r",
  usage: true,
  enabled: true,
  owner: false,
  forced: false,
  bypass: false,
  ...grants,
  delete: true,
  complex: false,
  mutates: false,
  rewrite: false,
  canCallUid: false,
  truncate: false,
  references: false,
  grants: [],
  columns: [
    { name: "owner_role", num: 1, type: 19, required: false, ...grants },
    { name: "published", num: 2, type: 16, required: false, ...grants },
  ],
  policies: [mine],
};
const flags: CheckFlags = {
  identity: Option.none(),
  surface: "direct",
  local: false,
  linked: false,
  remote: Option.none(),
  projectRef: Option.none(),
  dbUrl: Option.none(),
  intent: Option.none(),
  reproduce: false,
  base: Option.none(),
  snapshot: Option.none(),
  table: [],
  role: [],
  schema: [],
  operation: [],
};

let postgres: Postgres | undefined;

const run = (
  changes: Partial<Table>,
  rule?: string,
  selectors: Partial<CheckFlags> = {},
  engine: Postgres | null | undefined = postgres,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      if (rule !== undefined) {
        yield* fs.makeDirectory(path.join(cwd, "supabase"));
        yield* fs.writeFileString(
          path.join(cwd, "supabase", "rls-check.toml"),
          `[[rule]]
table = "public.docs"
role = "customer"
${rule}
`,
        );
      }
      const { rules, examples } = yield* readIntent(cwd, Option.none());
      const db: Inventory = {
        version: 170012,
        database: "example",
        roles: ["customer"],
        privileged: ["postgres"],
        schemas: ["public"],
        uid: null,
        tables: [{ ...table, ...changes }],
        routes: [],
        memberships: [],
        defaults: [],
      };
      const options = { ...flags, ...selectors };
      const rewritten = yield* rewritePolicies(db, engine ?? undefined);
      const report = yield* analyze(rewritten, options, rules, false, [], examples);
      return { ...report, changes: yield* snapshots(options, rewritten, report, false, examples) };
    }).pipe(Effect.provide(BunServices.layer)),
  );

describe("direct table access", () => {
  beforeAll(() =>
    openPostgres().pipe(
      Effect.tap((value) =>
        Effect.sync(() => {
          expect(value).toBeDefined();
          postgres = value;
        }),
      ),
      Effect.asVoid,
    ),
  );
  it.effect("proves immutable ownership separately from the allowed set of rows", () =>
    Effect.gen(function* () {
      const rule = 'update = "TRUE"\nimmutable=["owner_role"]';
      const update = { operation: ["update"] };
      const locked = yield* run({}, rule, update);
      expect(locked.transitions).toMatchObject([{ status: "pass", code: "same_value_required" }]);
      const permissive = { policies: [{ ...mine, check: allowed }] };
      const open = yield* run(permissive, rule, update);
      expect(open.results).toMatchObject([{ status: "pass" }]);
      expect(open.transitions).toMatchObject([
        { status: "review", code: "reassignment_not_excluded" },
      ]);
      const protectedOwner = {
        ...permissive,
        update: false,
        columns: table.columns.map((c) => ({ ...c, update: c.name === "published" })),
      };
      expect((yield* run(protectedOwner, rule, update)).transitions).toMatchObject([
        { status: "pass", code: "no_column_update" },
      ]);
      expect(
        (yield* run({ ...protectedOwner, mutates: true }, rule, update)).transitions,
      ).toMatchObject([{ status: "unknown", code: "write_effects" }]);
      expect(yield* Effect.flip(run({}, 'update="TRUE"\nimmutable=["missing"]'))).toMatchObject({
        code: "unknown_column",
      });
    }),
  );
  it.effect("compares policy semantics and preserves approved limits across rule removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = Option.some(path.join(yield* fs.makeTempDirectoryScoped(), "approved.json"));
      const select = { operation: ["select"] },
        save = { ...select, snapshot: file },
        check = { ...select, base: file };
      const rule = 'select = "owner_role = current_user"';
      yield* run({}, rule, save);
      expect(yield* Effect.flip(run({}, undefined, save))).toMatchObject({
        code: "snapshot_write_error",
      });
      const changed = (using: string | null, intent = rule) =>
        run({ policies: [{ ...mine, using }] }, intent, check);
      expect((yield* changed(`{BOOLEANTEST :arg ${roleMatch} :booltesttype 0}`)).changes).toEqual(
        [],
      );
      expect((yield* changed(allowed)).changes).toMatchObject([
        { kind: "policy", direction: "expanded" },
      ]);
      expect((yield* changed(null)).changes).toMatchObject([
        { kind: "policy", direction: "restricted" },
      ]);
      expect((yield* changed(published)).changes).toMatchObject([
        { kind: "policy", direction: "mixed" },
      ]);
      expect((yield* changed("{FUNCEXPR :funcid 10000}")).changes).toMatchObject([
        { kind: "policy", status: "unknown" },
      ]);
      expect(
        (yield* run({ policies: [{ ...mine, using: allowed }] }, undefined, check)).changes,
      ).toMatchObject([
        { kind: "intent", current: null, previous_check: "policy_outside_intent" },
        { kind: "policy", direction: "expanded" },
      ]);
    }).pipe(Effect.provide(BunServices.layer)),
  );
  it.effect("checks both versions of an updated row when RETURNING adds a SELECT requirement", () =>
    Effect.gen(function* () {
      const workflow = `update="owner_role = current_user"
[[example]]
name="publish"
table="public.docs"
role="customer"
operation="update"
columns=["published"]
row={owner_role="caller",published=false}
set={published=true}
expect="allow"`;
      const changes = {
        policies: [
          { ...mine, command: "w" },
          { ...mine, command: "r", using: published },
        ],
      };
      expect((yield* run(changes, workflow)).examples).toMatchObject([
        { status: "pass", observed: "allow" },
      ]);
      expect((yield* run(changes, workflow + '\nreturning=["published"]')).examples).toMatchObject([
        { status: "review", observed: "deny", code: "select_filtered" },
      ]);
      expect(
        (yield* run(
          changes,
          workflow
            .replace("published=false", "published=true")
            .replace("set={published=true}", "set={published=false}") + '\nreturning=["published"]',
        )).examples,
      ).toMatchObject([{ status: "review", code: "select_check_rejected" }]);
      expect((yield* run({ policies: [] }, workflow)).examples).toMatchObject([
        { status: "review", code: "using_filtered" },
      ]);
      expect((yield* run({ complex: true }, workflow)).examples).toMatchObject([
        { status: "unknown", code: "unsupported_statement" },
      ]);
    }),
  );
  it.effect("uses ALL's USING as the write check unless WITH CHECK overrides it", () =>
    Effect.gen(function* () {
      const rule = 'update = "owner_role = current_user"';
      const initial = yield* run({}, rule);
      expect(initial.results.map((r) => r.code)).toEqual([
        "caller_bound",
        "caller_bound",
        "intent_proved",
        "caller_bound",
      ]);
      const changed = yield* run({ policies: [{ ...mine, check: allowed }] }, rule);
      expect(changed.results.map((r) => r.code)).toEqual([
        "caller_bound",
        "unbound_access",
        "policy_outside_intent",
        "caller_bound",
      ]);
      expect(changed.results[2]?.evidence).toMatchObject([
        { kind: "grant" },
        { phase: "using", condition: "role_match" },
        { phase: "check", condition: "always_true" },
      ]);
    }),
  );
  it.effect(
    "combines restrictive gates with all permissive alternatives and keeps default deny separate",
    () =>
      Effect.gen(function* () {
        const open = { ...mine, name: "everyone", using: allowed };
        const limited = { ...mine, permissive: false };
        const result = yield* run({ policies: [open, limited] }, undefined, {
          operation: ["delete"],
        });
        expect(result.results).toMatchObject([{ status: "pass", code: "caller_bound" }]);
        const closed = yield* run({ policies: [limited] }, undefined, { operation: ["delete"] });
        expect(closed.results).toMatchObject([{ status: "denied", code: "policy_closed" }]);
      }),
  );
  it.effect("distinguishes NOT published from IS NOT TRUE on nullable rows", () =>
    Effect.gen(function* () {
      const policies = [{ ...mine, using: `{BOOLEANTEST :arg ${published} :booltesttype 1}` }];
      const select = { operation: ["select"] };
      expect((yield* run({ policies }, 'select = "NOT published"', select)).results).toMatchObject([
        { status: "review" },
      ]);
      expect(
        (yield* run({ policies }, 'select = "published IS NOT TRUE"', select)).results,
      ).toMatchObject([{ status: "pass" }]);
    }),
  );
  it.effect("requires enforcement even for an intentional public read", () =>
    Effect.gen(function* () {
      const read = (changes: Partial<Table>) =>
        run(changes, 'select = "TRUE"', { operation: ["select"] });
      expect((yield* read({ enabled: false })).results).toMatchObject([{ code: "rls_disabled" }]);
      expect((yield* read({ owner: true })).results).toMatchObject([{ code: "rls_bypassed" }]);
      expect((yield* read({ owner: true, forced: true })).results).toMatchObject([
        { status: "pass" },
      ]);
      expect((yield* read({ bypass: true, forced: true })).results).toMatchObject([
        { code: "rls_bypassed" },
      ]);
    }),
  );
  it.effect(
    "validates the entire file even when the broken rule is outside the operation filter",
    () =>
      Effect.gen(function* () {
        const issue = yield* Effect.flip(
          run({}, 'select = "publised IS TRUE"', { operation: ["insert"] }),
        );
        expect(issue).toMatchObject({
          code: "unknown_column",
          line: 4,
          column: 11,
          path: "supabase/rls-check.toml",
        });
        expect(yield* Effect.flip(run({}, 'select = "TRUE"\ndelete = "FALSE"'))).toMatchObject({
          code: "invalid_intent",
        });
        expect(yield* Effect.flip(run({}, 'select = "TRUE; SELECT 1"'))).toMatchObject({
          code: "invalid_expression",
        });
      }),
  );
  it.effect("preserves the review when a synthetic read would ignore constraints", () =>
    Effect.gen(function* () {
      const result = yield* run({ complex: true }, 'select = "FALSE"', {
        operation: ["select"],
        reproduce: true,
      });
      expect(result.results).toMatchObject([
        {
          status: "review",
          evidence: expect.arrayContaining([
            { kind: "confirmation_unknown", condition: "unsupported_fixture" },
          ]),
        },
      ]);
    }),
  );
  it.effect("leaves unavailable PostgreSQL policy rewrites unknown after privilege checks", () =>
    Effect.gen(function* () {
      const denied = yield* run(
        { usage: false, policies: [mine] },
        undefined,
        {
          operation: ["select"],
        },
        null,
      );
      expect(denied.results).toMatchObject([{ status: "denied", code: "no_grant" }]);
      const unresolved = yield* run({}, undefined, { operation: ["select"] }, null);
      expect(unresolved.results).toMatchObject([
        { status: "unknown", code: "policy_rewrite_unavailable" },
      ]);
      const publicWithoutPolicies = yield* run(
        { policies: [] },
        undefined,
        {
          operation: ["select"],
        },
        null,
      );
      expect(publicWithoutPolicies.results).toMatchObject([
        { status: "denied", code: "policy_closed" },
      ]);
    }),
  );
});
