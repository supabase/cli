import { it } from "@effect/vitest";
import { buildFactBase, type Delta, type Fact, type StableId } from "@supabase/pg-delta/core";
import { renderPlanFiles, ShadowLoadError } from "@supabase/pg-delta/frontends";
import { plan, type Action } from "@supabase/pg-delta/plan";
import { Effect } from "effect";
import { Pool } from "pg";
import { describe, expect } from "vitest";

import {
  formatPgDeltaNextSql,
  pgDeltaNextAdapterLayerFromLibraries,
  pgDeltaNextDefaultFormatOptions,
  pgDeltaNextProfile,
  schemaScopeExcludedDiagnostics,
  summarizePgDeltaNextHazards,
  summarizePgDeltaNextRemovals,
  type PgDeltaNextLibraries,
} from "./pgdelta-next-adapter.layer.ts";
import { PgDeltaNextAdapter, PgDeltaNextError } from "./pgdelta-next-adapter.service.ts";

interface FakeFactBase {
  readonly id: string;
}

interface FakePlanOptions {
  readonly managedView: string;
}

interface FakePlan {
  readonly source: string;
  readonly desired: string;
  readonly filteredDeltas?: Delta[];
}

interface FakeSubject {
  readonly id: string;
}

function fakeDiagnostic(code: string, subject: string) {
  return {
    code,
    severity: "warning" as const,
    subject: { id: subject },
    message: `${code} message`,
    context: { detail: code },
  };
}

function setupLibraries(sourcePool: Pool, desiredPool: Pool) {
  const state: {
    readonly resolveCalls: Array<{
      pool: Pool;
      options: {
        restrictToApplier?: boolean;
        redactSecrets?: boolean;
        skipBaseline?: boolean;
      };
      schema?: readonly string[];
    }>;
    readonly extractCalls: Array<{ pool: Pool; options: object | undefined }>;
    readonly planCalls: Array<{
      source: FakeFactBase;
      desired: FakeFactBase;
      options: FakePlanOptions & { redactSecrets: boolean };
    }>;
    readonly renderOptions: Array<{ allowDrops: boolean }>;
    readonly exportInputs: object[];
    readonly declarativeInputs: object[];
    readonly snapshotMetadata: object[];
  } = {
    resolveCalls: [],
    extractCalls: [],
    planCalls: [],
    renderOptions: [],
    exportInputs: [],
    declarativeInputs: [],
    snapshotMetadata: [],
  };

  const extract = (
    pool: Pool,
    options?: { redactSecrets?: boolean; statementTimeoutMs?: number },
  ) => {
    state.extractCalls.push({ pool, options });
    const source = pool === sourcePool;
    if (!source && pool !== desiredPool) {
      return Promise.reject(new Error("unexpected pool passed to fake extractor"));
    }
    return Promise.resolve({
      factBase: { id: source ? "source-facts" : "desired-facts" },
      pgVersion: source ? "15.9" : "17.6",
      diagnostics: [
        fakeDiagnostic(source ? "source-warning" : "desired-warning", source ? "s" : "d"),
      ],
    });
  };

  const libraries: PgDeltaNextLibraries<FakeFactBase, FakePlanOptions, FakePlan, FakeSubject> = {
    resolveProfile: (pool, options, schema) => {
      state.resolveCalls.push({ pool, options, ...(schema !== undefined ? { schema } : {}) });
      return Promise.resolve({
        id: "supabase",
        planOptions: { managedView: "shared-profile-options" },
        extract,
      });
    },
    plan: (source, desired, options) => {
      state.planCalls.push({ source, desired, options });
      return { source: source.id, desired: desired.id };
    },
    renderPlanFiles: (_generatedPlan, options) => {
      state.renderOptions.push(options);
      return {
        changes: true,
        files: [
          {
            suffix: "_1",
            contents: "CREATE TABLE public.widgets (id integer, display_name text);\n",
            transactional: true,
            actionCount: 2,
          },
          {
            suffix: "_2",
            contents:
              "-- pg-delta: transaction=false\nSET check_function_bodies = off;\n\nGRANT SELECT ON TABLE public.widgets TO anon;\n\nRESET ALL;\n",
            transactional: false,
            actionCount: 1,
          },
        ],
      };
    },
    buildSchemaExport: (_pool, input) => {
      state.exportInputs.push(input);
      return Promise.resolve({
        files: [{ name: "public/tables/items.sql", sql: "create table items();" }],
        diagnostics: [fakeDiagnostic("export-warning", "export")],
        manifest: {
          redactSecrets: true,
          scope: "database",
          profile: "supabase",
          defaultOwner: "postgres",
        },
      });
    },
    planSchemaFiles: (_targetPool, _shadowPool, _files, input) => {
      state.declarativeInputs.push(input);
      return Promise.resolve({
        plan: { source: "target-facts", desired: "loaded-files" },
        loadDiagnostics: [fakeDiagnostic("load-warning", "load")],
        targetDiagnostics: [fakeDiagnostic("target-warning", "target")],
        driftDiagnostics: [fakeDiagnostic("unmodeled_drift", "drift")],
        skipped: [{ file: "roles.sql", stmt: "create role ignored" }],
      });
    },
    serializeSnapshot: (factBase, metadata) => {
      state.snapshotMetadata.push(metadata);
      return JSON.stringify({ factBase: factBase.id, metadata });
    },
    serializePlan: (generatedPlan) => {
      return JSON.stringify(generatedPlan);
    },
    summarizeRemovals: () => ({
      extensions: ["pgcrypto"],
      extensionIntents: [
        { extension: "pg_cron", intentKind: "job", key: "refresh download metrics" },
      ],
    }),
    summarizeScopeExclusions: () => [],
    summarizeHazards: (_generatedPlan, diagnostics) => ({
      actions: [{ actionIndex: 0, kinds: ["data_loss"] }],
      dataLoss: [{ actionIndex: 0, sql: "TRUNCATE TABLE public.audit_log" }],
      coverage: diagnostics.some((diagnostic) => diagnostic.code === "unmodeled_drift")
        ? ["unmodeled_drift"]
        : [],
      kinds: diagnostics.some((diagnostic) => diagnostic.code === "unmodeled_drift")
        ? ["data_loss", "unmodeled_drift"]
        : ["data_loss"],
    }),
    encodeSubject: (subject) => `subject:${subject.id}`,
  };

  return {
    state,
    layer: pgDeltaNextAdapterLayerFromLibraries(libraries),
  };
}

const unusedLibraries: PgDeltaNextLibraries<string, Record<string, never>, FakePlan, string> = {
  resolveProfile: () => Promise.reject(new Error("unused")),
  plan: () => ({ source: "unused", desired: "unused" }),
  renderPlanFiles: () => ({ changes: false, files: [] }),
  buildSchemaExport: () =>
    Promise.resolve({
      files: [],
      diagnostics: [],
      manifest: { redactSecrets: true, scope: "database" },
    }),
  planSchemaFiles: () =>
    Promise.resolve({
      plan: { source: "unused", desired: "unused" },
      loadDiagnostics: [],
      targetDiagnostics: [],
      driftDiagnostics: [],
      skipped: [],
    }),
  serializeSnapshot: () => "unused",
  serializePlan: () => "unused",
  summarizeRemovals: () => ({ extensions: [], extensionIntents: [] }),
  summarizeScopeExclusions: () => [],
  summarizeHazards: () => ({ actions: [], dataLoss: [], coverage: [], kinds: [] }),
  encodeSubject: (subject) => subject,
};

describe("PgDeltaNextAdapter", () => {
  it("summarizes only root extension and extension-intent removals", () => {
    expect(
      summarizePgDeltaNextRemovals({
        deltas: [
          { verb: "remove", fact: { id: { kind: "extension", name: "uuid-ossp" }, payload: {} } },
          { verb: "remove", fact: { id: { kind: "extension", name: "pgcrypto" }, payload: {} } },
          {
            verb: "remove",
            fact: {
              id: { kind: "extension", name: "nested-extension" },
              parent: { kind: "schema", name: "extensions" },
              payload: {},
            },
          },
          {
            verb: "remove",
            fact: {
              id: {
                kind: "extensionIntent",
                ext: "pg_cron",
                intentKind: "job",
                key: "refresh download metrics",
              },
              payload: {},
            },
          },
          {
            verb: "remove",
            fact: {
              id: { kind: "comment", target: { kind: "extension", name: "pgcrypto" } },
              payload: {},
            },
          },
          {
            verb: "unlink",
            edge: {
              from: { kind: "extension", name: "pgcrypto" },
              to: { kind: "schema", name: "extensions" },
              kind: "depends",
            },
          },
        ],
      }),
    ).toEqual({
      extensions: ["pgcrypto", "uuid-ossp"],
      extensionIntents: [
        { extension: "pg_cron", intentKind: "job", key: "refresh download metrics" },
      ],
    });
  });

  it("derives semantic hazards and destructive non-DROP actions from the typed plan", () => {
    const destructiveAlter: Action = {
      sql: 'ALTER TABLE "public"."items" ALTER COLUMN "quantity" TYPE smallint;',
      verb: "alter",
      subject: { kind: "column", schema: "public", table: "items", name: "quantity" },
      change: { kind: "attribute", name: "type" },
      produces: [],
      consumes: [],
      destroys: [],
      releases: [],
      transactionality: "transactional",
      lockClass: "accessExclusive",
      newSegmentBefore: false,
      dataLoss: "destructive",
      rewriteRisk: true,
    };

    expect(
      summarizePgDeltaNextHazards({ actions: [destructiveAlter] }, [
        {
          code: "unmodeled_drift",
          severity: "warning",
          message: "a desired prerequisite is absent from the target",
        },
      ]),
    ).toEqual({
      actions: [
        {
          actionIndex: 0,
          kinds: ["data_loss", "rewrite_risk", "access_exclusive_lock"],
        },
      ],
      dataLoss: [{ actionIndex: 0, sql: destructiveAlter.sql }],
      coverage: ["unmodeled_drift"],
      kinds: ["data_loss", "rewrite_risk", "access_exclusive_lock", "unmodeled_drift"],
    });
  });

  it("pretty-prints SQL with the CLI default options", () => {
    expect(
      formatPgDeltaNextSql(
        "create table public.widgets (id integer, display_name text);",
        pgDeltaNextDefaultFormatOptions,
      ),
    ).toBe(`CREATE TABLE public.widgets (
  id           integer,
  display_name text
);
`);
  });

  it("renders selected-schema state without leaking other user or platform objects", () => {
    const schemaPublic = { kind: "schema", name: "public" } satisfies StableId;
    const schemaAuth = { kind: "schema", name: "auth" } satisfies StableId;
    const existingRole = { kind: "role", name: "app_owner" } satisfies StableId;
    const selectedTable = {
      kind: "table",
      schema: "public",
      name: "selected_items",
    } satisfies StableId;
    const unselectedSchema = { kind: "schema", name: "private_data" } satisfies StableId;
    const unselectedTable = {
      kind: "table",
      schema: "private_data",
      name: "hidden_items",
    } satisfies StableId;
    const platformTable = {
      kind: "table",
      schema: "auth",
      name: "hidden_platform_table",
    } satisfies StableId;
    const customRole = { kind: "role", name: "hidden_custom_role" } satisfies StableId;

    const fact = (id: StableId, payload: Fact["payload"] = {}, parent?: StableId): Fact =>
      parent === undefined ? { id, payload } : { id, parent, payload };

    const sourceFacts: Fact[] = [fact(schemaPublic), fact(schemaAuth), fact(existingRole)];
    const desiredFacts: Fact[] = [
      ...sourceFacts,
      fact(
        selectedTable,
        { persistence: "p", partitionBound: null, partitionKey: null, parentTable: null },
        schemaPublic,
      ),
      fact(
        { kind: "comment", target: selectedTable },
        { text: "selected table metadata" },
        selectedTable,
      ),
      fact(unselectedSchema),
      fact(
        unselectedTable,
        { persistence: "p", partitionBound: null, partitionKey: null, parentTable: null },
        unselectedSchema,
      ),
      fact(
        platformTable,
        { persistence: "p", partitionBound: null, partitionKey: null, parentTable: null },
        schemaAuth,
      ),
      fact(customRole, { login: true, config: [] }),
    ];
    const desiredEdges = [{ from: selectedTable, to: existingRole, kind: "owner" }] as const;

    const profile = pgDeltaNextProfile(["public", "auth"]);
    const generated = plan(
      buildFactBase(sourceFacts, []),
      buildFactBase(desiredFacts, [...desiredEdges]),
      { policy: profile.policy },
    );
    const rendered = renderPlanFiles(generated, { allowDrops: true });
    const sql = rendered.files.map((file) => file.contents).join("\n");

    expect(sql).toContain('CREATE TABLE "public"."selected_items"');
    expect(sql).toContain("selected table metadata");
    expect(sql).toContain('OWNER TO "app_owner"');
    for (const leakedName of [
      "private_data",
      "hidden_items",
      "hidden_platform_table",
      "hidden_custom_role",
    ]) {
      expect(sql).not.toContain(leakedName);
    }
  });

  it("keeps an event trigger whose function is in a selected schema in a scoped plan", () => {
    const schemaPublic = { kind: "schema", name: "public" } satisfies StableId;
    const schemaPrivate = { kind: "schema", name: "private_data" } satisfies StableId;
    const selectedFunction = {
      kind: "function",
      schema: "public",
      name: "on_ddl",
      args: [],
    } satisfies StableId;
    const unselectedFunction = {
      kind: "function",
      schema: "private_data",
      name: "audit_ddl",
      args: [],
    } satisfies StableId;
    const selectedTrigger = { kind: "eventTrigger", name: "log_ddl" } satisfies StableId;
    const unselectedTrigger = { kind: "eventTrigger", name: "audit_ddl" } satisfies StableId;
    const platformTrigger = { kind: "eventTrigger", name: "pgrst_ddl_watch" } satisfies StableId;
    const routine = (id: typeof selectedFunction | typeof unselectedFunction, parent: StableId) =>
      ({
        id,
        parent,
        payload: {
          language: "plpgsql",
          returnType: "event_trigger",
          body: " begin null; end ",
        },
      }) satisfies Fact;
    const eventTrigger = (
      id: typeof selectedTrigger | typeof unselectedTrigger | typeof platformTrigger,
      fn: typeof selectedFunction | typeof unselectedFunction,
    ) =>
      ({
        id,
        payload: {
          event: "ddl_command_end",
          enabled: "O",
          tags: [],
          functionSchema: fn.schema,
          functionName: fn.name,
        },
      }) satisfies Fact;

    const sharedFacts: Fact[] = [
      { id: schemaPublic, payload: {} },
      { id: schemaPrivate, payload: {} },
      routine(selectedFunction, schemaPublic),
      routine(unselectedFunction, schemaPrivate),
    ];
    // A platform trigger on a selected-schema function exists only in the database; the
    // Supabase profile's exclusion must keep a scoped run from dropping it.
    const sourceFacts: Fact[] = [...sharedFacts, eventTrigger(platformTrigger, selectedFunction)];
    const desiredFacts: Fact[] = [
      ...sharedFacts,
      eventTrigger(selectedTrigger, selectedFunction),
      eventTrigger(unselectedTrigger, unselectedFunction),
      {
        id: { kind: "comment", target: selectedTrigger },
        parent: selectedTrigger,
        payload: { text: "logs ddl" },
      },
    ];
    const desiredEdges = [
      { from: selectedTrigger, to: selectedFunction, kind: "depends" },
      { from: unselectedTrigger, to: unselectedFunction, kind: "depends" },
    ] as const;

    const generated = plan(
      buildFactBase(sourceFacts, [
        { from: platformTrigger, to: selectedFunction, kind: "depends" },
      ]),
      buildFactBase(desiredFacts, [...desiredEdges]),
      { policy: pgDeltaNextProfile(["public"]).policy },
    );
    const sql = renderPlanFiles(generated, { allowDrops: true })
      .files.map((file) => file.contents)
      .join("\n");

    expect(sql).toContain('CREATE EVENT TRIGGER "log_ddl"');
    expect(sql).toContain('EXECUTE FUNCTION "public"."on_ddl"()');
    expect(sql).not.toContain("audit_ddl");
    expect(sql).not.toContain("pgrst_ddl_watch");
    // A comment hangs off the trigger, not its function, so the scope still filters it;
    // both it and the unselected trigger are reported instead of dropped silently.
    expect(sql).not.toContain("logs ddl");
    expect(schemaScopeExcludedDiagnostics(generated, ["public"])).toEqual([
      {
        origin: "plan",
        code: "schema_scope_excluded",
        severity: "warning",
        subject: "comment:(eventTrigger:log_ddl)",
        message:
          "comment:(eventTrigger:log_ddl) belongs to no schema, so the --schema filter left its changes out",
        context: { kind: "comment", schemas: ["public"] },
      },
      {
        origin: "plan",
        code: "schema_scope_excluded",
        severity: "warning",
        subject: "eventTrigger:audit_ddl",
        message:
          "eventTrigger:audit_ddl belongs to no schema, so the --schema filter left its changes out",
        context: { kind: "eventTrigger", schemas: ["public"] },
      },
    ]);
    expect(schemaScopeExcludedDiagnostics(generated, undefined)).toEqual([]);
  });

  it("reports no schema-scope exclusions for schema objects, removals or dependency links", () => {
    const removedRole = { kind: "role", name: "retired_role" } satisfies StableId;
    const changedRole = { kind: "role", name: "app_admin" } satisfies StableId;
    const ownerRole = { kind: "role", name: "app_owner" } satisfies StableId;
    const ownedTrigger = { kind: "eventTrigger", name: "audit_ddl" } satisfies StableId;
    const publication = { kind: "publication", name: "app_pub" } satisfies StableId;
    const table = { kind: "table", schema: "private_data", name: "hidden" } satisfies StableId;
    const publicTable = { kind: "table", schema: "public", name: "items" } satisfies StableId;
    expect(
      schemaScopeExcludedDiagnostics(
        {
          filteredDeltas: [
            { verb: "remove", fact: { id: removedRole, payload: {} } },
            { verb: "unlink", edge: { from: removedRole, to: table, kind: "owner" } },
            { verb: "add", fact: { id: table, payload: {} } },
            { verb: "add", fact: { id: { kind: "schema", name: "private_data" }, payload: {} } },
            {
              verb: "add",
              fact: { id: { kind: "comment", target: table }, parent: table, payload: {} },
            },
            { verb: "set", id: changedRole, attr: "login", from: false, to: true },
            // A dependency link renders no SQL, so adding a public table to a publication
            // under `-s public` does not report the publication as left out.
            { verb: "link", edge: { from: publication, to: publicTable, kind: "depends" } },
            // pg-delta points owner edges from the object to its role, so an owner change
            // on an event trigger is reported under the trigger.
            { verb: "link", edge: { from: ownedTrigger, to: ownerRole, kind: "owner" } },
          ],
        },
        ["public"],
      ).map((diagnostic) => diagnostic.subject),
    ).toEqual(["eventTrigger:audit_ddl", "role:app_admin"]);
  });

  it("folds a comment, ACL or security label into its object when both were left out", () => {
    const extension = { kind: "extension", name: "pg_trgm" } satisfies StableId;
    const trigger = { kind: "eventTrigger", name: "log_ddl" } satisfies StableId;
    expect(
      schemaScopeExcludedDiagnostics(
        {
          filteredDeltas: [
            { verb: "add", fact: { id: extension, payload: {} } },
            {
              verb: "add",
              fact: { id: { kind: "comment", target: extension }, parent: extension, payload: {} },
            },
            {
              verb: "add",
              fact: {
                id: { kind: "acl", target: extension, grantee: "authenticated" },
                parent: extension,
                payload: {},
              },
            },
            {
              verb: "add",
              fact: {
                id: { kind: "securityLabel", target: extension, provider: "anon" },
                parent: extension,
                payload: {},
              },
            },
            {
              verb: "set",
              id: { kind: "comment", target: trigger },
              attr: "text",
              from: "old",
              to: "new",
            },
          ],
        },
        ["public"],
      ).map((diagnostic) => diagnostic.subject),
    ).toEqual(["comment:(eventTrigger:log_ddl)", "extension:pg_trgm"]);
  });

  it.effect("adds schema-scope warnings to scoped diff and declarative plans only", () => {
    const sourcePool = new Pool();
    const desiredPool = new Pool();
    const role = { kind: "role", name: "app_admin" } satisfies StableId;
    const scopedPlan: FakePlan = {
      source: "s",
      desired: "d",
      filteredDeltas: [{ verb: "add", fact: { id: role, payload: {} } }],
    };
    const layer = pgDeltaNextAdapterLayerFromLibraries({
      ...unusedLibraries,
      summarizeScopeExclusions: (generatedPlan, schema) =>
        schemaScopeExcludedDiagnostics(
          { filteredDeltas: generatedPlan.filteredDeltas ?? [] },
          schema,
        ),
      resolveProfile: () =>
        Promise.resolve({
          id: "supabase",
          planOptions: {},
          extract: () => Promise.resolve({ factBase: "facts", pgVersion: "17.6", diagnostics: [] }),
        }),
      plan: () => scopedPlan,
      planSchemaFiles: () =>
        Promise.resolve({
          plan: scopedPlan,
          loadDiagnostics: [],
          targetDiagnostics: [],
          driftDiagnostics: [],
          skipped: [],
        }),
    });
    const excluded = expect.objectContaining({
      origin: "plan",
      code: "schema_scope_excluded",
      severity: "warning",
      subject: "role:app_admin",
    });

    return Effect.gen(function* () {
      const adapter = yield* PgDeltaNextAdapter;
      const scopedDiff = yield* adapter.diff({
        sourcePool,
        desiredPool,
        allowDrops: false,
        debug: false,
        schema: ["public"],
      });
      expect(scopedDiff.diagnostics).toEqual([excluded]);
      const fullDiff = yield* adapter.diff({
        sourcePool,
        desiredPool,
        allowDrops: false,
        debug: false,
      });
      expect(fullDiff.diagnostics).toEqual([]);

      const scopedPlanResult = yield* adapter.planDeclarativeSchema({
        targetPool: sourcePool,
        shadowPool: desiredPool,
        files: [],
        allowDrops: false,
        debug: false,
        schema: ["public"],
      });
      expect(scopedPlanResult.diagnostics).toEqual([excluded]);
      yield* Effect.promise(() => Promise.all([sourcePool.end(), desiredPool.end()]));
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resolves one shared profile for a pool-to-pool diff and emits structured debug data",
    () => {
      const sourcePool = new Pool();
      const desiredPool = new Pool();
      const { layer, state } = setupLibraries(sourcePool, desiredPool);

      return Effect.gen(function* () {
        const adapter = yield* PgDeltaNextAdapter;
        const result = yield* adapter.diff({
          sourcePool,
          desiredPool,
          allowDrops: true,
          debug: true,
          schema: ["public"],
          formatOptions: '{"keywordCase":"upper","indent":4}',
        });

        expect(state.resolveCalls).toEqual([
          {
            pool: sourcePool,
            options: { redactSecrets: true },
            schema: ["public"],
          },
        ]);
        expect(state.extractCalls).toEqual([
          { pool: sourcePool, options: { redactSecrets: true } },
          { pool: desiredPool, options: { redactSecrets: true } },
        ]);
        expect(state.planCalls).toEqual([
          {
            source: { id: "source-facts" },
            desired: { id: "desired-facts" },
            options: { redactSecrets: true, managedView: "shared-profile-options" },
          },
        ]);
        expect(state.renderOptions).toEqual([{ allowDrops: true }]);
        expect(result.files).toMatchObject([
          { sequence: 1, suffix: "_1", transactionMode: "transactional", actionCount: 2 },
          { sequence: 2, suffix: "_2", transactionMode: "none", actionCount: 1 },
        ]);
        expect(result.diagnostics.map(({ origin, subject }) => ({ origin, subject }))).toEqual([
          { origin: "source", subject: "subject:s" },
          { origin: "desired", subject: "subject:d" },
        ]);
        expect(result.debug).toEqual({
          sourceSnapshot: expect.stringContaining("source-facts"),
          desiredSnapshot: expect.stringContaining("desired-facts"),
          plan: '{"source":"source-facts","desired":"desired-facts"}',
        });
        expect(state.snapshotMetadata).toEqual([
          { pgVersion: "15.9", redactSecrets: true, profile: "supabase" },
          { pgVersion: "17.6", redactSecrets: true, profile: "supabase" },
        ]);
        yield* Effect.promise(() => Promise.all([sourcePool.end(), desiredPool.end()]));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "normalizes declarative export and planning results with reorder enabled by default",
    () => {
      const targetPool = new Pool();
      const shadowPool = new Pool();
      const { layer, state } = setupLibraries(targetPool, shadowPool);

      return Effect.gen(function* () {
        const adapter = yield* PgDeltaNextAdapter;
        const exported = yield* adapter.exportDeclarativeSchema({
          pool: targetPool,
          formatOptions:
            '{"keywordCase":"lower","commaStyle":"leading","indent":4,"maxWidth":100,"alignColumns":true,"alignKeyValues":false,"preserveRoutineBodies":true,"preserveViewBodies":false,"preserveRuleBodies":true,"ignored":"value"}',
        });
        expect(exported.files).toEqual([
          { name: "public/tables/items.sql", sql: "create table items();" },
        ]);
        expect(exported.manifest).toEqual({
          redactSecrets: true,
          scope: "database",
          profile: "supabase",
          defaultOwner: "postgres",
          files: ["public/tables/items.sql"],
        });
        expect(exported.diagnostics[0]).toMatchObject({
          origin: "export",
          subject: "subject:export",
        });
        expect(state.exportInputs).toHaveLength(1);
        expect(state.exportInputs[0]).toMatchObject({
          layout: "grouped",
          format: {
            keywordCase: "lower",
            commaStyle: "leading",
            indent: 4,
            maxWidth: 100,
            alignColumns: true,
            alignKeyValues: false,
            preserveRoutineBodies: true,
            preserveViewBodies: false,
            preserveRuleBodies: true,
          },
        });
        expect(state.exportInputs[0]).not.toHaveProperty("formatOptions");

        yield* adapter.exportDeclarativeSchema({
          pool: targetPool,
        });
        expect(state.exportInputs[1]).toMatchObject({
          format: pgDeltaNextDefaultFormatOptions,
        });

        const planned = yield* adapter.planDeclarativeSchema({
          targetPool,
          shadowPool,
          files: exported.files,
          allowDrops: true,
          allowSameDatabaseIdentity: true,
          strictFunctionBodies: true,
          debug: true,
          formatOptions: "null",
          manifest: {
            redactSecrets: true,
            scope: "database",
            loadOrder: ["public/tables/items.sql"],
          },
        });
        expect(state.declarativeInputs).toHaveLength(1);
        expect(state.declarativeInputs[0]).toMatchObject({
          reorder: true,
          connectionReuse: "reconnect-on-stuck",
          isolatedShadow: true,
          allowSameDatabaseIdentity: true,
          strictFunctionBodies: true,
          seedAssumedSchemas: false,
          strictDataStatements: true,
          manifest: { loadOrder: ["public/tables/items.sql"] },
        });
        expect(state.declarativeInputs[0]).not.toHaveProperty("scope");
        expect(state.declarativeInputs[0]).not.toHaveProperty("redactSecrets");
        expect(planned.diagnostics.map((diagnostic) => diagnostic.origin)).toEqual([
          "declarativeLoad",
          "declarativeTarget",
          "declarativeDrift",
          "declarativeLoad",
        ]);
        expect(planned.diagnostics.at(-2)).toMatchObject({
          origin: "declarativeDrift",
          code: "unmodeled_drift",
          subject: "subject:drift",
        });
        // Statements the loader could not model become coverage diagnostics here, so
        // they travel the shared diagnostic report (warn by default, fail under
        // `--strict-coverage`) instead of only living in the unread `skipped` field.
        expect(planned.diagnostics.at(-1)).toEqual({
          origin: "declarativeLoad",
          code: "skipped_statement",
          severity: "warning",
          subject: "roles.sql",
          message:
            "pg-delta could not load a declarative schema statement from roles.sql: create role ignored",
          context: { file: "roles.sql", statement: "create role ignored" },
        });
        expect(planned.hazards).toEqual({
          actions: [{ actionIndex: 0, kinds: ["data_loss"] }],
          dataLoss: [{ actionIndex: 0, sql: "TRUNCATE TABLE public.audit_log" }],
          coverage: ["unmodeled_drift"],
          kinds: ["data_loss", "unmodeled_drift"],
        });
        expect(planned.skipped).toEqual([{ file: "roles.sql", statement: "create role ignored" }]);
        expect(planned.removals).toEqual({
          extensions: ["pgcrypto"],
          extensionIntents: [
            { extension: "pg_cron", intentKind: "job", key: "refresh download metrics" },
          ],
        });
        expect(planned.debug).toEqual({
          plan: '{"source":"target-facts","desired":"loaded-files"}',
        });
        expect(planned.files.map((file) => file.sql)).toEqual([
          "CREATE TABLE public.widgets (id integer, display_name text);\n",
          "-- pg-delta: transaction=false\nSET check_function_bodies = off;\n\nGRANT SELECT ON TABLE public.widgets TO anon;\n\nRESET ALL;\n",
        ]);
        expect(state.renderOptions).toEqual([{ allowDrops: true }]);

        // Without the flag the option is omitted, so pg-delta keeps its warn-by-default policy.
        yield* adapter.planDeclarativeSchema({
          targetPool,
          shadowPool,
          files: exported.files,
          allowDrops: true,
          debug: false,
        });
        expect(state.declarativeInputs[1]).not.toHaveProperty("strictFunctionBodies");
        yield* Effect.promise(() => Promise.all([targetPool.end(), shadowPool.end()]));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("forwards plan-time vault_presence into the diagnostic report", () => {
    const sourcePool = new Pool();
    const desiredPool = new Pool();
    const layer = pgDeltaNextAdapterLayerFromLibraries({
      ...unusedLibraries,
      resolveProfile: () =>
        Promise.resolve({
          id: "supabase",
          planOptions: {},
          extract: () =>
            Promise.resolve({
              factBase: "facts",
              pgVersion: "17.6",
              diagnostics: [],
            }),
        }),
      plan: () => ({
        source: "s",
        desired: "d",
        diagnostics: [fakeDiagnostic("vault_presence", "vault")],
      }),
      renderPlanFiles: () => ({ changes: false, files: [] }),
      encodeSubject: (subject) =>
        typeof subject === "object" && subject !== null && "id" in subject
          ? `subject:${String(Reflect.get(subject, "id"))}`
          : String(subject),
      summarizeHazards: () => ({
        actions: [],
        dataLoss: [],
        coverage: ["vault_presence"],
        kinds: ["vault_presence"],
      }),
    });

    return Effect.gen(function* () {
      const adapter = yield* PgDeltaNextAdapter;
      const result = yield* adapter.diff({
        sourcePool,
        desiredPool,
        allowDrops: false,
        debug: false,
      });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          origin: "plan",
          code: "vault_presence",
          subject: "subject:vault",
        }),
      ]);
      expect(result.hazards.kinds).toEqual(["vault_presence"]);
      yield* Effect.promise(() => Promise.all([sourcePool.end(), desiredPool.end()]));
    }).pipe(Effect.provide(layer));
  });

  it.effect("preserves shadow-load diagnostics in the actionable error", () => {
    const targetPool = new Pool();
    const shadowPool = new Pool();
    const cause = new ShadowLoadError("2 files cannot apply", [
      {
        code: "stuck_statement",
        severity: "error",
        message: 'extensions/pg_cron.sql: extension "pg_cron" already exists',
        context: { rounds: 6 },
      },
      {
        code: "stuck_statement",
        severity: "error",
        message: 'extensions/pg_net.sql: extension "pg_net" already exists',
      },
    ]);
    const failingLayer = pgDeltaNextAdapterLayerFromLibraries({
      ...unusedLibraries,
      planSchemaFiles: () => Promise.reject(cause),
    });

    return Effect.gen(function* () {
      const adapter = yield* PgDeltaNextAdapter;
      const error = yield* adapter
        .planDeclarativeSchema({
          targetPool,
          shadowPool,
          files: [],
          allowDrops: false,
          debug: false,
        })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(PgDeltaNextError);
      expect(error.message).toBe(
        'Declarative schema planning failed: 2 files cannot apply\n  - extensions/pg_cron.sql: extension "pg_cron" already exists\n  - extensions/pg_net.sql: extension "pg_net" already exists',
      );
      expect(error.diagnostics).toEqual([
        {
          code: "stuck_statement",
          severity: "error",
          message: 'extensions/pg_cron.sql: extension "pg_cron" already exists',
          context: { rounds: 6 },
        },
        {
          code: "stuck_statement",
          severity: "error",
          message: 'extensions/pg_net.sql: extension "pg_net" already exists',
        },
      ]);
      expect(error.cause).toBe(cause);
      yield* Effect.promise(() => Promise.all([targetPool.end(), shadowPool.end()]));
    }).pipe(Effect.provide(failingLayer));
  });

  it.effect("maps a synchronous render failure to a typed planning error", () => {
    const targetPool = new Pool();
    const shadowPool = new Pool();
    const cause = new Error("render exploded");
    const failingLayer = pgDeltaNextAdapterLayerFromLibraries({
      ...unusedLibraries,
      renderPlanFiles: () => {
        throw cause;
      },
    });

    return Effect.gen(function* () {
      const adapter = yield* PgDeltaNextAdapter;
      const error = yield* adapter
        .planDeclarativeSchema({
          targetPool,
          shadowPool,
          files: [],
          allowDrops: false,
          debug: false,
        })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(PgDeltaNextError);
      expect(error).toMatchObject({
        operation: "declarativePlan",
        message: "Declarative schema planning failed: render exploded",
        cause,
      });
      yield* Effect.promise(() => Promise.all([targetPool.end(), shadowPool.end()]));
    }).pipe(Effect.provide(failingLayer));
  });
});
