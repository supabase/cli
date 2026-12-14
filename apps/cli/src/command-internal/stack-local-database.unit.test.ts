import { describe, expect, it } from "@effect/vitest";
import { StackError } from "@supabase/stack/effect";
import { Effect } from "effect";

import { startDatabaseOrStop } from "./stack-local-database.ts";

describe("startDatabaseOrStop", () => {
  const attempt = (kind: string) =>
    Effect.gen(function* () {
      let stops = 0;
      const exit = yield* startDatabaseOrStop({
        start: Effect.void,
        ready: Effect.fail(new StackError({ operation: "ready", message: "not ready", kind })),
        stop: Effect.sync(() => {
          stops += 1;
        }),
      }).pipe(Effect.exit);
      return { failed: exit._tag === "Failure", stops };
    });

  it.effect("stops the database the preload guard rejected", () =>
    Effect.gen(function* () {
      expect(yield* attempt("preload-excluded")).toEqual({ failed: true, stops: 1 });
    }),
  );

  it.effect("leaves a database whose readiness timed out to the owner's re-checks", () =>
    Effect.gen(function* () {
      expect(yield* attempt("health-timeout")).toEqual({ failed: true, stops: 0 });
    }),
  );
});
