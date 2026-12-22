import { describe, expect, it } from "@effect/vitest";

import { routingArgsFor } from "./routing-args.ts";

describe("routingArgsFor", () => {
  it.each([[["help", "functions", "serve"]], [["help", "search", "start", "the", "stack"]]])(
    "keeps help in the path, so %j never routes like the words after it",
    (args) => {
      expect(routingArgsFor(args)?.path).toEqual(args);
    },
  );
});
