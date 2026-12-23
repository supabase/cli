import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { helpSearchDeclaration } from "./search.command.ts";

const checkLimit = (limit: number) =>
  helpSearchDeclaration.hooks.onFlagsParsed({ task: ["create", "a", "branch"], limit });

describe("help search --limit", () => {
  it.effect.each([1, 5, 10])("accepts %d", (limit) =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* Effect.exit(checkLimit(limit)))).toBe(true);
    }),
  );

  it.effect.each([0, 11, -1])("rejects %d before the search loads", (limit) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkLimit(limit));
      expect(error._tag).toBe("HelpSearchLimitError");
      expect(error.message).toBe("--limit must be between 1 and 10.");
    }),
  );
});
