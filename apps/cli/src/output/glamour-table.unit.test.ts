import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { preparePrinter } from "../ui/active.ts";

import { setLook } from "../shared/output/look.ts";
import { renderGlamourTable } from "./glamour-table.ts";

describe("renderGlamourTable", () => {
  it("matches the PITR-backup table fixture", () => {
    const out = renderGlamourTable(
      ["REGION", "WALG", "PITR", "EARLIEST TIMESTAMP", "LATEST TIMESTAMP"],
      [["Southeast Asia (Singapore)", "true", "true", "0", "0"]],
    );

    const expected =
      "\n" +
      "  \n" +
      "   REGION                     | WALG | PITR | EARLIEST TIMESTAMP | LATEST TIMESTAMP \n" +
      "  ----------------------------|------|------|--------------------|------------------\n" +
      "   Southeast Asia (Singapore) | true | true | 0                  | 0                \n" +
      "\n";

    expect(out).toBe(expected);
  });

  it("matches the logical-backup table fixture", () => {
    const out = renderGlamourTable(
      ["REGION", "BACKUP TYPE", "STATUS", "CREATED AT (UTC)"],
      [["Southeast Asia (Singapore)", "PHYSICAL", "COMPLETED", "2026-02-08 16:44:07"]],
    );

    const expected =
      "\n" +
      "  \n" +
      "   REGION                     | BACKUP TYPE | STATUS    | CREATED AT (UTC)    \n" +
      "  ----------------------------|-------------|-----------|---------------------\n" +
      "   Southeast Asia (Singapore) | PHYSICAL    | COMPLETED | 2026-02-08 16:44:07 \n" +
      "\n";

    expect(out).toBe(expected);
  });
});

describe("renderGlamourTable on a terminal in the next look", () => {
  const terminal = { isTTY: true, hasColors: () => true };

  beforeAll(() => Effect.runPromise(preparePrinter()));

  beforeEach(() => {
    setLook("next");
    vi.stubEnv("NO_COLOR", "");
    vi.stubEnv("CLICOLOR", "");
    vi.stubEnv("CLICOLOR_FORCE", "");
    vi.stubEnv("CI", "");
  });

  afterEach(() => {
    setLook("current");
    vi.unstubAllEnvs();
  });

  it("keeps the established bordered table in the current look", () => {
    setLook("current");
    expect(renderGlamourTable(["ID", "NAME"], [["supabase", "Supabase"]], terminal)).toBe(
      "\n  \n   ID       | NAME     \n  ----------|----------\n   supabase | Supabase \n\n",
    );
  });

  it("drops the borders, shows a Title Case heading and indents rows two spaces", () => {
    const out = renderGlamourTable(
      ["ID", "NAME"],
      [
        ["supabase", "Supabase"],
        ["conservative-purple-3w52ch0", "Supabase Dev"],
      ],
      terminal,
    );

    expect(stripVTControlCharacters(out)).toBe(
      "\n" +
        "  ID                            Name\n" +
        "  supabase                      Supabase\n" +
        "  conservative-purple-3w52ch0   Supabase Dev\n",
    );
  });

  it("shows one record as label/value rows when its labels fit the label column", () => {
    const out = renderGlamourTable(
      ["ID", "NAME", "REGION"],
      [["abc", "Dev", "eu-west-1"]],
      terminal,
    );

    expect(stripVTControlCharacters(out)).toBe(
      "  ID              abc\n  Name            Dev\n  Region          eu-west-1\n",
    );
  });

  it("keeps one record as a table when a label is too long for the label column", () => {
    const out = renderGlamourTable(
      ["REGION", "WALG", "EARLIEST TIMESTAMP"],
      [["East US", "true", "0"]],
      terminal,
    );

    expect(stripVTControlCharacters(out)).toBe(
      "\n  Region    WALG   Earliest Timestamp\n  East US   Yes    0\n",
    );
  });

  it("keeps one long-labelled record as label/value rows when its table is wider than the terminal", () => {
    const out = renderGlamourTable(
      ["REGION", "WALG", "EARLIEST TIMESTAMP"],
      [["East US", "true", "0"]],
      { ...terminal, columns: 30 },
    );

    expect(stripVTControlCharacters(out)).toBe(
      "  Region              East US\n  WALG                Yes\n  Earliest Timestamp  0\n",
    );
  });

  it("keeps the layout without colour", () => {
    vi.stubEnv("NO_COLOR", "1");

    const out = renderGlamourTable(["ID", "NAME"], [["supabase", "Supabase"]], terminal);

    expect(stripVTControlCharacters(out)).toBe("\n  ID         Name\n  supabase   Supabase\n");
  });

  it("sizes columns by visible width when cells carry colour", () => {
    const out = renderGlamourTable(["NAME", "STATUS"], [["\u001b[32mweb\u001b[39m", "ok"]], {
      isTTY: true,
    });

    expect(stripVTControlCharacters(out)).toBe("\n  Name   Status\n  web    ● Ok\n");
  });
});
