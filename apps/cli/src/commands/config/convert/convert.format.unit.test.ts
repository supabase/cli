import { CliConfigConvertError } from "@supabase/config/effect/convert";
import { describe, expect, it } from "vitest";

import { toTomlReport } from "./convert-to-toml.format.ts";
import {
  convertReport,
  PLAIN_REPORT_STYLE,
  refusalMessage,
  undoCommand,
} from "./convert.format.ts";

describe("convert format", () => {
  it("includes the line in refusals only when known", () => {
    const base = { reason: "parse_error", detail: "bad" } as const;
    expect(refusalMessage(new CliConfigConvertError({ ...base, sourceLine: 3 }))).toBe(
      "cannot convert supabase/config.toml at line 3: bad. supabase/config.toml was not changed.",
    );
    expect(refusalMessage(new CliConfigConvertError(base))).toBe(
      "cannot convert supabase/config.toml: bad. supabase/config.toml was not changed.",
    );
  });

  it("quotes project roots the shell would split in the undo command", () => {
    expect(undoCommand("../my app", "supabase/config.toml.bak", "posix")).toBe(
      "mv -- '../my app/supabase/config.toml.bak' '../my app/supabase/config.toml' && rm -- '../my app/supabase/config.jsonc'",
    );
  });

  it("ends mv and rm options before a project root that starts with a dash", () => {
    expect(undoCommand("-demo", "supabase/config.toml.bak", "posix")).toBe(
      "mv -- -demo/supabase/config.toml.bak -demo/supabase/config.toml && rm -- -demo/supabase/config.jsonc",
    );
  });

  it("renders a PowerShell undo that removes config.jsonc only after the move succeeds", () => {
    expect(undoCommand("", "supabase/config.toml.bak", "windows")).toBe(
      "Move-Item -LiteralPath supabase/config.toml.bak -Destination supabase/config.toml; if ($?) { Remove-Item -LiteralPath supabase/config.jsonc }",
    );
  });

  it("lists relocated comments and a VS Code failure in the report", () => {
    const report = convertReport({
      dryRun: true,
      backup: "supabase/config.toml.bak",
      undo: "mv a b",
      moved: [
        { line: 3, text: "# a", anchor: ["api", "schemas"] },
        { line: 7, text: "# b", anchor: ["auth", "x"] },
      ],
      vscodeUpdated: false,
      vscodeFailure: "Could not parse JSON in .vscode/settings.json: bad",
    });

    expect(report).toContain(
      [
        "  ℹ 2 comments relocated",
        "    Comments inside nested arrays or inline tables move to the line above their key.",
        "    line 3 → api.schemas  # a",
        "    line 7 → auth.x  # b",
        "",
        "  ⚠ Could not update .vscode/settings.json",
        "    Could not parse JSON in .vscode/settings.json: bad.",
        '    Add "https://supabase.com/schemas/": true under "json.schemaDownload.trustedDomains" to trust the config schema.',
      ].join("\n"),
    );
  });

  it("styles headings, markers and paths through the given style", () => {
    const tag = (name: string) => (text: string) => `<${name}>${text}</${name}>`;
    const report = convertReport(
      {
        dryRun: false,
        backup: "supabase/config.toml.bak",
        undo: "mv a b",
        moved: [],
        vscodeUpdated: false,
        vscodeFailure: undefined,
      },
      {
        ...PLAIN_REPORT_STYLE,
        green: tag("g"),
        blue: tag("u"),
        code: tag("c"),
        bold: tag("b"),
        dim: tag("d"),
      },
    );

    expect(report.split("\n").slice(0, 5)).toEqual([
      "<g>✓</g> <b>Converted supabase/config.toml to supabase/config.jsonc</b>",
      "",
      "  <b>Changes</b>",
      "    <g>+</g> Created  <c>supabase/config.jsonc</c>",
      "    <u>></u> Moved    <c>supabase/config.toml</c> <d>to</d> <c>supabase/config.toml.bak</c>",
    ]);
  });

  it("escapes control characters in relocated comments of the forward report", () => {
    const report = convertReport({
      dryRun: false,
      backup: "supabase/config.toml.bak",
      undo: "mv a b",
      moved: [{ line: 1, text: "# \u001b[31mred", anchor: ["a\nb"] }],
      vscodeUpdated: false,
      vscodeFailure: undefined,
    });

    expect(report).toContain("\\u001b");
    expect(report).toContain("a\\u000ab");
    expect(report).not.toContain("\u001b");
  });

  it("escapes control characters in relocated comments of the TOML report", () => {
    const report = toTomlReport({
      dryRun: false,
      jsonFile: "config.jsonc",
      backup: "supabase/config.jsonc.bak",
      undo: "mv a b",
      moved: [{ line: 1, text: "// \u001b[31mred", anchor: ["a\nb"] }],
    });

    expect(report).toContain("\\u001b");
    expect(report).toContain("a\\u000ab");
    expect(report).not.toContain("\u001b");
  });
});
