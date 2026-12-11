import { describe, expect, it } from "vitest";
import { renderComputeDetails } from "../../../shared/compute/compute-format.ts";

describe("renderComputeDetails", () => {
  it("pads every label to the widest one", () => {
    expect(
      renderComputeDetails([
        ["State", "active"],
        ["Runtime", "node"],
      ]),
    ).toBe("  State    active\n  Runtime  node\n");
  });

  it("drops rows whose value is empty", () => {
    expect(
      renderComputeDetails([
        ["State", "active"],
        ["Image", ""],
      ]),
    ).toBe("  State  active\n");
  });

  // Several reported fields are optional in the API contract, so a compute can
  // answer with nothing worth rendering. Returning "" rather than a bare newline
  // keeps the caller from printing an empty block under its headline.
  it("renders nothing at all when every value is empty", () => {
    expect(
      renderComputeDetails([
        ["Image", ""],
        ["URL", ""],
      ]),
    ).toBe("");
  });
});
