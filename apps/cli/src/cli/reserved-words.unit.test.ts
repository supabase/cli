import { describe, expect, it } from "@effect/vitest";
import { Record as Rec } from "effect";

import { flattenSubcommands } from "../docs/docs-introspection.ts";
import { legacyFeatures, optInGates, type SelectedFeatures } from "./feature-gates.ts";
import { rootCommandForFeatures } from "./root.ts";

/** Every combination of opt-in features, starting from all of them off. */
const everySelection = Rec.keys(optInGates).reduce<ReadonlyArray<SelectedFeatures>>(
  (selections, feature) => [
    ...selections,
    ...selections.map((features) => optInGates[feature].optIn(features)),
  ],
  [legacyFeatures],
);

describe("reserved command words", () => {
  it.each(everySelection.map((features) => [features]))(
    "keeps search a word of help and never a top-level command: %j",
    (features) => {
      const topLevel = flattenSubcommands(rootCommandForFeatures(features));
      const names = topLevel.flatMap(({ name, alias }) => (alias ? [name, alias] : [name]));
      const help = topLevel.find(({ name }) => name === "help");

      expect(names).not.toContain("search");
      expect(help === undefined ? [] : flattenSubcommands(help).map(({ name }) => name)).toEqual([
        "search",
      ]);
    },
  );
});
