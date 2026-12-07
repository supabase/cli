import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option, Redacted } from "effect";

import { mockCommandSettings } from "../../tests/helpers/command-mocks.ts";
import { mockOutput } from "../../tests/helpers/mocks.ts";
import { DbExecError } from "./db-connection.errors.ts";
import type { DbSession } from "./db-connection.service.ts";
import {
  dropObjectsEachSql,
  dropObjectsSql,
  dropUserSchemas,
  type DropUserSchemasOptions,
} from "./drop-objects.ts";
import type { ResolvedTarget } from "./target/resolve-target.ts";

const LOCKS_EXHAUSTED = {
  code: "53200",
  message: "out of shared memory",
  hint: "You might need to increase max_locks_per_transaction.",
} as const;
const REF = "abcdefghijklmnopqrst";
const LINKED: ResolvedTarget = {
  kind: "linked",
  ref: REF,
  source: "flag",
  matchesLinkedRef: true,
} as ResolvedTarget;

class DropFailed {
  constructor(
    readonly message: string,
    readonly suggestion: string | undefined,
  ) {}
}

type Failures = Partial<
  Record<string, { readonly code?: string; readonly message: string; readonly hint?: string }>
>;

const fakeSession = (failures: Failures) => {
  const execs: Array<string> = [];
  const session = {
    exec: (sql: string) =>
      Effect.suspend(() => {
        execs.push(sql);
        const failure = failures[sql];
        return failure === undefined ? Effect.void : Effect.fail(new DbExecError(failure));
      }),
  } as unknown as DbSession;
  return { session, execs };
};

const run = (failures: Failures, options: Partial<DropUserSchemasOptions<DropFailed>> = {}) => {
  const { session, execs } = fakeSession(failures);
  const out = mockOutput();
  const layer = Layer.mergeAll(out.layer, mockCommandSettings({ workdir: "/tmp" }));
  return dropUserSchemas(session, {
    target: LINKED,
    isLocal: false,
    mapError: (message, suggestion) => new DropFailed(message, suggestion),
    ...options,
  }).pipe(
    Effect.provide(layer),
    Effect.exit,
    Effect.map((exit) => ({
      exit,
      execs,
      stderr: out.stderrText,
    })),
  );
};

const failure = (result: { readonly exit: Exit.Exit<void, DropFailed> }): DropFailed => {
  if (Exit.isSuccess(result.exit)) throw new Error("expected the drop to fail");
  const error = Option.getOrUndefined(Cause.findErrorOption(result.exit.cause));
  if (error === undefined) throw new Error("expected a typed failure");
  return error;
};

describe("dropUserSchemas", () => {
  it.effect("drops everything in one transaction when it fits", () =>
    Effect.gen(function* () {
      const result = yield* run({});
      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.execs).toEqual(["BEGIN", dropObjectsSql, "COMMIT"]);
      expect(result.stderr).toBe("");
    }),
  );

  it.effect(
    "fails without a partial-state note when the transaction fails for another reason",
    () =>
      Effect.gen(function* () {
        const result = yield* run({
          [dropObjectsSql]: { code: "2BP01", message: "cannot drop function uuid_nil()" },
        });
        expect(result.execs).toEqual(["BEGIN", dropObjectsSql, "ROLLBACK"]);
        expect(failure(result)).toEqual(
          new DropFailed("cannot drop function uuid_nil()", undefined),
        );
      }),
  );

  it.effect("does not fall back on an out-of-memory 53200 that is not lock exhaustion", () =>
    Effect.gen(function* () {
      const result = yield* run({ [dropObjectsSql]: { code: "53200", message: "out of memory" } });
      expect(result.execs).not.toContain(dropObjectsEachSql);
      expect(failure(result)).toEqual(new DropFailed("out of memory", undefined));
    }),
  );

  it.effect("falls back on a translated lock-exhaustion error", () =>
    Effect.gen(function* () {
      const result = yield* run({
        [dropObjectsSql]: {
          code: "53200",
          message: "mémoire partagée épuisée",
          hint: "Vous pourriez avoir besoin d'augmenter max_locks_per_transaction.",
        },
      });
      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.execs).toContain(dropObjectsEachSql);
    }),
  );

  it.effect("does not fall back when the rollback fails, and reports both errors", () =>
    Effect.gen(function* () {
      const result = yield* run({
        [dropObjectsSql]: LOCKS_EXHAUSTED,
        ROLLBACK: { message: "connection terminated" },
      });
      expect(result.execs).not.toContain(dropObjectsEachSql);
      const error = failure(result);
      expect(error.message).toContain("out of shared memory");
      expect(error.message).toContain("connection terminated");
      expect(error.suggestion).toBeUndefined();
    }),
  );

  it.effect("rolls back and drops object by object when the transaction runs out of locks", () =>
    Effect.gen(function* () {
      const result = yield* run({ [dropObjectsSql]: LOCKS_EXHAUSTED });
      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.execs).toEqual(["BEGIN", dropObjectsSql, "ROLLBACK", dropObjectsEachSql]);
      expect(result.stderr).toContain("dropping them in separate transactions");
      expect(result.stderr).toContain("If this stops partway, run the command again.");
    }),
  );

  it.effect("falls back when the commit runs out of locks", () =>
    Effect.gen(function* () {
      const result = yield* run({ COMMIT: LOCKS_EXHAUSTED });
      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.execs).toEqual([
        "BEGIN",
        dropObjectsSql,
        "COMMIT",
        "ROLLBACK",
        dropObjectsEachSql,
      ]);
    }),
  );

  it.effect("fails without falling back when the commit fails for another reason", () =>
    Effect.gen(function* () {
      const result = yield* run({ COMMIT: { code: "40001", message: "could not serialize" } });
      expect(result.execs).not.toContain(dropObjectsEachSql);
      expect(failure(result)).toEqual(new DropFailed("could not serialize", undefined));
    }),
  );

  it.effect("says the database is partly reset when an object-by-object drop fails", () =>
    Effect.gen(function* () {
      const result = yield* run({
        [dropObjectsSql]: LOCKS_EXHAUSTED,
        [dropObjectsEachSql]: { code: "42501", message: "must be owner of table t" },
      });
      const error = failure(result);
      expect(error.message).toBe("must be owner of table t");
      expect(error.suggestion).toContain("The database may be partly reset");
      expect(error.suggestion).toContain("Fix the error above, then run the command again.");
      expect(error.suggestion).not.toContain("max_locks_per_transaction");
    }),
  );

  it.effect("uses the caller's rerun step in the partial-state note", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          [dropObjectsSql]: LOCKS_EXHAUSTED,
          [dropObjectsEachSql]: { code: "42501", message: "must be owner of table t" },
        },
        { rerun: "run supabase db reset --version 1" },
      );
      expect(failure(result).suggestion).toContain(
        "Fix the error above, then run supabase db reset --version 1.",
      );
    }),
  );

  it.effect("names the linked ref when a single object still exhausts the lock table", () =>
    Effect.gen(function* () {
      const result = yield* run({
        [dropObjectsSql]: LOCKS_EXHAUSTED,
        [dropObjectsEachSql]: LOCKS_EXHAUSTED,
      });
      const { suggestion } = failure(result);
      expect(suggestion).toContain("The database may be partly reset");
      expect(suggestion).toContain("show max_locks_per_transaction;");
      expect(suggestion).toContain(
        `supabase postgres-config update --experimental --remote=${REF} --config max_locks_per_transaction=1024`,
      );
      expect(suggestion).toContain(`supabase config push --remote=${REF}`);
      expect(suggestion).toContain("wait for the restart to finish");
    }),
  );

  it.effect("derives the ref from a Supabase pooler db-url", () =>
    Effect.gen(function* () {
      const result = yield* run(
        { [dropObjectsSql]: LOCKS_EXHAUSTED, [dropObjectsEachSql]: LOCKS_EXHAUSTED },
        {
          target: {
            kind: "db-url",
            url: Redacted.make(
              `postgresql://postgres.${REF}:secret@aws-0-us-east-1.pooler.supabase.com:5432/postgres`,
            ),
          },
        },
      );
      expect(failure(result).suggestion).toContain(`--remote=${REF}`);
    }),
  );

  it.effect("points a non-Supabase db-url at postgresql.conf instead of postgres-config", () =>
    Effect.gen(function* () {
      const result = yield* run(
        { [dropObjectsSql]: LOCKS_EXHAUSTED, [dropObjectsEachSql]: LOCKS_EXHAUSTED },
        {
          target: {
            kind: "db-url",
            url: Redacted.make("postgresql://postgres:secret@db.example.com:5432/postgres"),
          },
        },
      );
      const { suggestion } = failure(result);
      expect(suggestion).toContain("postgresql.conf");
      expect(suggestion).not.toContain("postgres-config");
      expect(suggestion).not.toContain("<");
    }),
  );

  it.effect("points a local database at [db.settings] and a stack restart", () =>
    Effect.gen(function* () {
      const result = yield* run(
        { [dropObjectsSql]: LOCKS_EXHAUSTED, [dropObjectsEachSql]: LOCKS_EXHAUSTED },
        { target: { kind: "local" }, isLocal: true },
      );
      const { suggestion } = failure(result);
      expect(suggestion).toContain("[db.settings]");
      expect(suggestion).toContain("supabase stop");
      expect(suggestion).not.toContain("postgres-config");
    }),
  );
});

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe("drop SQL", () => {
  it("commits after every step only in the per-object block", () => {
    expect(count(dropObjectsSql, "commit;")).toBe(0);
    expect(count(dropObjectsEachSql, "commit;")).toBe(count(dropObjectsEachSql, "execute format("));
  });

  it("clears the migration history first only in the per-object block", () => {
    const history = "'supabase_migrations'";
    expect(dropObjectsEachSql.indexOf(history)).toBeLessThan(
      dropObjectsEachSql.indexOf("drop schema if exists"),
    );
    expect(dropObjectsSql.indexOf(history)).toBeGreaterThan(
      dropObjectsSql.indexOf("drop table if exists"),
    );
  });

  it("drops each view, materialized view and sequence the tables loop skips in its own loop", () => {
    for (const sql of [dropObjectsSql, dropObjectsEachSql]) {
      /* pg_class.relkind is case sensitive: a sequence is 'S', never 's'. */
      const kinds = [...sql.matchAll(/c\.relkind = '(.)'/gu)].map(([, kind]) => kind);
      expect(kinds.filter((kind) => !/^[ritvmcfpSI]$/u.test(kind ?? ""))).toEqual([]);
      expect(/c\.relkind not in \(([^)]*)\)/u.exec(sql)?.[1]).toBe("'c', 'S', 'v', 'm'");
      const drops = sql.split("end loop;").flatMap((loop) => {
        const kind = /c\.relkind = '(.)'/u.exec(loop)?.[1];
        const command = /'drop ([a-z ]+) if exists/u.exec(loop)?.[1];
        return kind === undefined || command === undefined ? [] : [[kind, command]];
      });
      /* Composite types ('c') go with the types loop. */
      expect(drops).toEqual([
        ["v", "view"],
        ["m", "materialized view"],
        ["S", "sequence"],
      ]);
    }
  });
});
