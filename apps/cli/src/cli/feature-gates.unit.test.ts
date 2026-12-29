import { describe, expect, it } from "@effect/vitest";
import { Record as Rec } from "effect";
import { legacyFeatures, optInGates, type SelectedFeatures } from "./feature-gates.ts";

const features = Rec.keys(optInGates);
const allOn = features.reduce<SelectedFeatures>(
  (current, feature) => optInGates[feature].optIn(current),
  legacyFeatures,
);

describe("opt-in gates", () => {
  it("starts with every feature off", () => {
    expect(features.filter((feature) => !optInGates[feature].isOff(legacyFeatures))).toEqual([]);
  });

  it.each(features)("%s turns on and off without touching the other features", (feature) => {
    const others = features.filter((other) => other !== feature);
    const gate = optInGates[feature];

    const on = gate.optIn(legacyFeatures);
    expect(gate.isOff(on)).toBe(false);
    expect(others.filter((other) => !optInGates[other].isOff(on))).toEqual([]);

    const off = gate.optOut(allOn);
    expect(gate.isOff(off)).toBe(true);
    expect(others.filter((other) => optInGates[other].isOff(off))).toEqual([]);
  });

  it("opts out of a feature that was opted in twice", () => {
    const twice = optInGates.warehouse.optIn(optInGates.warehouse.optIn(legacyFeatures));

    expect(optInGates.warehouse.isOff(optInGates.warehouse.optOut(twice))).toBe(true);
  });
});
