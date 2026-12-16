import { describe, expect, it } from "@effect/vitest";

import type { Block } from "../../ui/output.ts";
import { plainOf } from "../../ui/text.ts";
import { responseBlocks } from "./api-command.view.ts";

const NOW = Date.parse("2026-11-20T10:00:00Z");

const rowsOf = (blocks: ReadonlyArray<Block>) =>
  blocks.flatMap((block) =>
    block._tag === "Details" ? block.rows.map((row) => [row.label, plainOf(row.value)]) : [],
  );

describe("responseBlocks", () => {
  it("shows a resource as a titled group with states, yes/no and dashes people read", () => {
    const blocks = responseBlocks(
      {
        data: {
          type: "warehouse_context",
          id: "abc",
          attributes: { enabled: false, query_connectivity: "not_checked", apply_lag: null },
        },
      },
      NOW,
    );

    expect(
      blocks.some(
        (block) =>
          block._tag === "Lines" && plainOf(block.lines[0]?.text ?? []) === "Warehouse context",
      ),
    ).toBe(true);
    expect(rowsOf(blocks)).toEqual([
      ["ID", "abc"],
      ["Enabled", "No"],
      ["Query connectivity", "● Not checked"],
      ["Apply lag", "–"],
    ]);
  });

  it("shows a one-item list as rows rather than a one-row table", () => {
    const blocks = responseBlocks(
      { data: [{ type: "warehouse_metric", id: "p95", attributes: { aggregation: "p95" } }] },
      NOW,
    );

    expect(blocks.some((block) => block._tag === "Table")).toBe(false);
    expect(rowsOf(blocks)).toEqual([
      ["ID", "p95"],
      ["Aggregation", "p95"],
    ]);
  });

  it("tables samples with exact times and rounds floating-point noise", () => {
    const blocks = responseBlocks(
      {
        points: [
          { timestamp: 1795001740, value: 0.24000000000000002 },
          { timestamp: 1795001800, value: null },
        ],
      },
      NOW,
    );

    const table = blocks.find((block) => block._tag === "Table");
    expect(table?._tag === "Table" && table.rows.map((row) => row.map(plainOf))).toEqual([
      ["2026-11-18T11:35:40Z", "0.24"],
      ["2026-11-18T11:36:40Z", "–"],
    ]);
  });

  it("shows when something was observed as an age", () => {
    const blocks = responseBlocks({ observed_at: "2026-11-17T10:00:00Z" }, NOW);

    expect(rowsOf(blocks)).toEqual([["Observed at", "3d ago"]]);
  });
});
