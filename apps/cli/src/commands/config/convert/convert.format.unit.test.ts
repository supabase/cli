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
    const toml = "/repo/supabase/config.toml";
    expect(refusalMessage(new CliConfigConvertError({ ...base, sourceLine: 3 }), toml)).toBe(
      "cannot convert /repo/supabase/config.toml at line 3: bad. /repo/supabase/config.toml was not changed.",
    );
    expect(refusalMessage(new CliConfigConvertError(base), toml)).toBe(
      "cannot convert /repo/supabase/config.toml: bad. /repo/supabase/config.toml was not changed.",
    );
  });

  it("quotes project paths the shell would split in the undo command", () => {
    expect(
      undoCommand(
        "/my app/supabase/config.toml.bak",
        "/my app/supabase/config.toml",
        "/my app/supabase/config.jsonc",
        "posix",
      ),
    ).toBe(
      "mv -- '/my app/supabase/config.toml.bak' '/my app/supabase/config.toml' && rm -- '/my app/supabase/config.jsonc'",
    );
  });

  it("ends mv and rm options before a path that starts with a dash", () => {
    expect(
      undoCommand("-demo/config.toml.bak", "-demo/config.toml", "-demo/config.jsonc", "posix"),
    ).toBe("mv -- -demo/config.toml.bak -demo/config.toml && rm -- -demo/config.jsonc");
  });

  it("renders a PowerShell undo that removes config.jsonc only after the move succeeds", () => {
    expect(
      undoCommand(
        "C:\\repo\\supabase\\config.toml.bak",
        "C:\\repo\\supabase\\config.toml",
        "C:\\repo\\supabase\\config.jsonc",
        "windows",
      ),
    ).toBe(
      "Move-Item -LiteralPath 'C:\\repo\\supabase\\config.toml.bak' -Destination 'C:\\repo\\supabase\\config.toml'; if ($?) { Remove-Item -LiteralPath 'C:\\repo\\supabase\\config.jsonc' }",
    );
  });

  it("lists relocated comments and a VS Code failure in the report", () => {
    const report = convertReport({
      dryRun: true,
      tomlPath: "/repo/supabase/config.toml",
      jsoncPath: "/repo/supabase/config.jsonc",
      backupPath: "/repo/supabase/config.toml.bak",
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
        tomlPath: "/repo/supabase/config.toml",
        jsoncPath: "/repo/supabase/config.jsonc",
        backupPath: "/repo/supabase/config.toml.bak",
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
      "<g>✓</g> <b>Converted /repo/supabase/config.toml to /repo/supabase/config.jsonc</b>",
      "",
      "  <b>Changes</b>",
      "    <g>+</g> Created  <c>/repo/supabase/config.jsonc</c>",
      "    <u>></u> Moved    <c>/repo/supabase/config.toml</c> <d>to</d> <c>/repo/supabase/config.toml.bak</c>",
    ]);
  });

  it("escapes control characters in relocated comments of the forward report", () => {
    const report = convertReport({
      dryRun: false,
      tomlPath: "/repo/supabase/config.toml",
      jsoncPath: "/repo/supabase/config.jsonc",
      backupPath: "/repo/supabase/config.toml.bak",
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
      jsonPath: "/repo/supabase/config.jsonc",
      tomlPath: "/repo/supabase/config.toml",
      backupPath: "/repo/supabase/config.jsonc.bak",
      undo: "mv a b",
      moved: [{ line: 1, text: "// \u001b[31mred", anchor: ["a\nb"] }],
    });

    expect(report).toContain("\\u001b");
    expect(report).toContain("a\\u000ab");
    expect(report).not.toContain("\u001b");
  });
});
