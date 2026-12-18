import { Effect } from "effect";
import { parseTree, value, type Node } from "./policy.ts";

declare const SUPABASE_CLI_VERSION: string | undefined;

export interface Postgres {
  readonly exec: (sql: string) => Effect.Effect<boolean>;
  readonly rewrite: (statement: string) => Effect.Effect<Node | undefined>;
  readonly signature: (funcid: number) => Effect.Effect<readonly number[] | undefined>;
  readonly createEnum: Effect.Effect<{ name: string; oid: number } | undefined>;
}

export const openPostgres = Effect.fn("DbRls.openPostgres")(function* () {
  const instance = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const { PGlite } = await import("@electric-sql/pglite");
        if (typeof SUPABASE_CLI_VERSION !== "string") return await PGlite.create();
        const [wasm, data] = await Promise.all([
          import("../../../../node_modules/@electric-sql/pglite/dist/pglite.wasm", {
            with: { type: "file" },
          }),
          import("../../../../node_modules/@electric-sql/pglite/dist/pglite.data", {
            with: { type: "file" },
          }),
        ]);
        const wasmModule = await WebAssembly.compile(await Bun.file(wasm.default).arrayBuffer());
        return await PGlite.create({ fsBundle: Bun.file(data.default), wasmModule });
      },
      catch: () => undefined,
    }),
    (db) =>
      Effect.tryPromise({ try: () => db.close(), catch: () => undefined }).pipe(Effect.ignore),
  ).pipe(Effect.option);
  if (instance._tag === "None") return undefined;
  const db = instance.value;
  const ready = yield* Effect.tryPromise({
    try: async () => {
      const version = await db.query<{ server_version_num: string }>(
        "SELECT current_setting('server_version_num') AS server_version_num",
      );
      const versionNumber = Number(version.rows[0]?.server_version_num);
      if (!Number.isSafeInteger(versionNumber) || versionNumber < 170000 || versionNumber >= 180000)
        return false;
      await db.exec(
        "SET debug_print_rewritten = on; SET debug_pretty_print = off; SET client_min_messages = log;",
      );
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
  if (!ready) return undefined;

  const exec = Effect.fn("DbRls.postgresExec")(function* (sql: string) {
    return yield* Effect.tryPromise({
      try: () => db.exec(sql).then(() => true),
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
  });
  const rewrite = Effect.fn("DbRls.postgresRewrite")(function* (statement: string) {
    const name = `rls_${crypto.randomUUID().replaceAll("-", "")}`;
    const trees: Node[] = [];
    const query = Effect.tryPromise({
      try: async () => {
        await db.exec(`PREPARE ${name} AS ${statement}`, {
          onNotice: (notice) => {
            const detail = notice.detail?.trim();
            if (
              notice.message !== "rewritten parse tree:" ||
              !detail?.startsWith("({QUERY ") ||
              !detail.endsWith("})")
            )
              return;
            const root = parseTree(detail.slice(1, -1));
            if (
              root?.tag === "QUERY" &&
              ["1", "2", "3", "4"].includes(value(root, "commandType") ?? "")
            )
              trees.push(root);
          },
        });
        await db.exec(`DEALLOCATE ${name}`);
      },
      catch: () => undefined,
    });
    const prepared = yield* query.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    return prepared && trees.length === 1 ? trees[0] : undefined;
  });
  const signature = Effect.fn("DbRls.postgresSignature")(function* (funcid: number) {
    if (!Number.isSafeInteger(funcid) || funcid < 1) return undefined;
    return yield* Effect.tryPromise({
      try: async () => {
        const result = await db.query<{ args: number[] | null }>(
          "SELECT proargtypes::oid[] AS args FROM pg_catalog.pg_proc WHERE oid = $1::oid",
          [funcid],
        );
        const args = result.rows[0]?.args;
        return args?.every(Number.isSafeInteger) ? args : undefined;
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
  let enumSequence = 0;
  const createEnum = Effect.gen(function* () {
    const name = `_rls_enum_${enumSequence++}`;
    const created = yield* exec(`CREATE TYPE pg_temp.${name} AS ENUM ('marker')`);
    if (!created) return undefined;
    const oid = yield* Effect.tryPromise({
      try: async () => {
        const result = await db.query<{ oid: number | null }>(
          "SELECT typ.oid FROM pg_catalog.pg_type typ JOIN pg_catalog.pg_namespace ns ON ns.oid=typ.typnamespace WHERE ns.oid=pg_my_temp_schema() AND typ.typname=$1",
          [name],
        );
        const value = result.rows[0]?.oid;
        return value !== null && value !== undefined && Number.isSafeInteger(value)
          ? value
          : undefined;
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    return oid === undefined ? undefined : { name, oid };
  }).pipe(Effect.withSpan("DbRls.postgresEnum"));
  return { exec, rewrite, signature, createEnum } satisfies Postgres;
});
