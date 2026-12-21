import { describe, expect, it } from "@effect/vitest";

import { routingArgsFor } from "./routing-args.ts";

describe("routingArgsFor", () => {
  it("routes help <noun> like the noun itself", () => {
    expect(routingArgsFor(["help", "functions", "serve"])?.path).toEqual(["functions", "serve"]);
  });

  it("keeps help search as its own path, whatever the task words name", () => {
    expect(routingArgsFor(["help", "search", "start", "the", "stack"])?.path).toEqual([
      "help",
      "search",
      "start",
      "the",
      "stack",
    ]);
  });
});
