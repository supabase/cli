import { Option } from "effect";
import { describe, expect, it } from "vitest";

import {
  encodeLintResults,
  filterLintResult,
  LINT_LEVEL_ENUM,
  type LintResult,
  parseLintIgnoreRule,
  parseLintResult,
} from "./lint.format.ts";

describe("LINT_LEVEL_ENUM", () => {
  it("maps warning/error and the plpgsql_check 'warning extra' level", () => {
    expect(LINT_LEVEL_ENUM.toEnum("warning")).toBe(0);
    expect(LINT_LEVEL_ENUM.toEnum("error")).toBe(1);
    expect(LINT_LEVEL_ENUM.toEnum("warning extra")).toBe(0);
    expect(LINT_LEVEL_ENUM.toEnum("none")).toBe(-1);
  });
});

describe("parseLintResult", () => {
  it("parses the plpgsql_check payload and overrides function with <schema>.<proname>", () => {
    const result = parseLintResult(
      `{"function":"22751","issues":[{"level":"error","message":"boom"}]}`,
      "public.f1",
    );
    expect(result.function).toBe("public.f1");
    expect(result.issues).toEqual([{ level: "error", message: "boom" }]);
  });

  it("drops empty omitempty fields and keeps nested statement/query", () => {
    const result = parseLintResult(
      `{"issues":[{"level":"warning","message":"m","statement":{"lineNumber":"6","text":"RAISE"},"hint":"","context":"ctx"}]}`,
      "public.f",
    );
    expect(result.issues[0]).toEqual({
      level: "warning",
      message: "m",
      statement: { lineNumber: "6", text: "RAISE" },
      context: "ctx",
    });
  });

  it("throws on malformed json", () => {
    expect(() => parseLintResult("malformed", "public.f")).toThrow();
  });

  it("throws on rejected shapes (top-level array/scalar, non-array issues, scalar entry)", () => {
    expect(() => parseLintResult("[]", "public.f")).toThrow();
    expect(() => parseLintResult("42", "public.f")).toThrow();
    expect(() => parseLintResult(`{"issues":"nope"}`, "public.f")).toThrow();
    expect(() => parseLintResult(`{"issues":{}}`, "public.f")).toThrow();
    expect(() => parseLintResult(`{"issues":["not-an-object"]}`, "public.f")).toThrow();
  });

  it("throws on issue fields with the wrong JSON type", () => {
    expect(() => parseLintResult(`{"issues":[{"level":123,"message":"m"}]}`, "public.f")).toThrow();
    expect(() =>
      parseLintResult(`{"issues":[{"level":"warning","message":true}]}`, "public.f"),
    ).toThrow();
    expect(() =>
      parseLintResult(
        `{"issues":[{"level":"warning","message":"m","statement":{"lineNumber":6}}]}`,
        "public.f",
      ),
    ).toThrow();
    expect(() =>
      parseLintResult(
        `{"issues":[{"level":"warning","message":"m","statement":"nope"}]}`,
        "public.f",
      ),
    ).toThrow();
  });

  it("throws on a present non-string top-level function field, accepts string/absent", () => {
    expect(() => parseLintResult(`{"function":123,"issues":[]}`, "public.f")).toThrow();
    expect(parseLintResult(`{"function":"x","issues":[]}`, "public.f")).toEqual({
      function: "public.f",
      issues: [],
    });
    expect(parseLintResult(`{"issues":[]}`, "public.f")).toEqual({
      function: "public.f",
      issues: [],
    });
  });

  it("tolerates accepted shapes (null, missing issues, unknown fields)", () => {
    expect(parseLintResult("null", "public.f")).toEqual({ function: "public.f", issues: [] });
    expect(parseLintResult("{}", "public.f")).toEqual({ function: "public.f", issues: [] });
    expect(parseLintResult(`{"issues":null}`, "public.f")).toEqual({
      function: "public.f",
      issues: [],
    });
    expect(parseLintResult(`{"unknown":1,"issues":[]}`, "public.f")).toEqual({
      function: "public.f",
      issues: [],
    });
  });

  it("decodes a null array element to an empty issue", () => {
    // Included in the issues array, not skipped; `filterLintResult` later drops it since
    // `toEnum("")` returns -1.
    const result = parseLintResult(`{"issues":[null]}`, "public.f");
    expect(result.issues).toEqual([{ level: "", message: "" }]);
  });

  it("null element alongside real issues normalizes to an empty issue without throwing", () => {
    const result = parseLintResult(
      `{"issues":[null,{"level":"error","message":"boom"}]}`,
      "public.f",
    );
    expect(result.issues).toEqual([
      { level: "", message: "" },
      { level: "error", message: "boom" },
    ]);
  });
});

describe("filterLintResult", () => {
  const result: ReadonlyArray<LintResult> = [
    {
      function: "public.f1",
      issues: [
        { level: "warning", message: "test 1a" },
        { level: "error", message: "test 1b" },
      ],
    },
    { function: "private.f2", issues: [{ level: "warning extra", message: "test 2" }] },
  ];

  it("keeps every result at the warning threshold", () => {
    expect(filterLintResult(result, LINT_LEVEL_ENUM.toEnum("warning"), [])).toEqual(result);
  });

  it("drops warning-only results at the error threshold", () => {
    expect(filterLintResult(result, LINT_LEVEL_ENUM.toEnum("error"), [])).toEqual([
      { function: "public.f1", issues: [{ level: "error", message: "test 1b" }] },
    ]);
  });

  it("drops only issues matching an ignore rule's SQLSTATE and literal message text", () => {
    const temp = {
      level: "error",
      message: `relation "pg_temp.scratch_rows" does not exist`,
      sqlState: "42P01",
    };
    const lookalike = {
      level: "error",
      message: `relation "pg_tempx" does not exist`,
      sqlState: "42P01",
    };
    const other = { level: "error", message: "pg_temp. column", sqlState: "42703" };
    const untagged = { level: "error", message: "pg_temp. without a code" };
    const results: ReadonlyArray<LintResult> = [
      { function: "public.f1", issues: [temp, lookalike, other, untagged] },
      { function: "public.f2", issues: [temp] },
    ];
    const minLevel = LINT_LEVEL_ENUM.toEnum("warning");

    expect(filterLintResult(results, minLevel, [{ sqlState: "42P01", text: "pg_temp." }])).toEqual([
      { function: "public.f1", issues: [lookalike, other, untagged] },
    ]);
    expect(filterLintResult(results, minLevel, [{ sqlState: "42P01", text: "" }])).toEqual([
      { function: "public.f1", issues: [other, untagged] },
    ]);
    expect(
      filterLintResult(results, minLevel, [
        { sqlState: "42P01", text: "nomatch" },
        { sqlState: "42P01", text: "pg_temp." },
      ]),
    ).toEqual([{ function: "public.f1", issues: [lookalike, other, untagged] }]);
    expect(filterLintResult(results, minLevel, [{ sqlState: "42P01", text: "PG_TEMP." }])).toEqual(
      results,
    );
  });
});

describe("parseLintIgnoreRule", () => {
  it("accepts a SQLSTATE, upper-cased, with optional text after the first colon", () => {
    expect(parseLintIgnoreRule("42P01")).toEqual(Option.some({ sqlState: "42P01", text: "" }));
    expect(parseLintIgnoreRule("42p01:pg_temp.")).toEqual(
      Option.some({ sqlState: "42P01", text: "pg_temp." }),
    );
    expect(parseLintIgnoreRule("42P01:a:b")).toEqual(
      Option.some({ sqlState: "42P01", text: "a:b" }),
    );
  });

  it("rejects values that are not a five-character SQLSTATE or have empty text", () => {
    for (const raw of ["", "42P0", "42P011", "42-01", " 42P01", "42P01:", "pg_temp"]) {
      expect(Option.isNone(parseLintIgnoreRule(raw))).toBe(true);
    }
  });
});

describe("encodeLintResults", () => {
  it("emits struct-order keys, drops empty omitempty fields, trailing newline", () => {
    const results: ReadonlyArray<LintResult> = [
      {
        function: "public.f1",
        issues: [
          {
            level: "error",
            message: `record "r" has no field "c"`,
            statement: { lineNumber: "6", text: "RAISE" },
            context: `SQL expression "r.c"`,
            sqlState: "42703",
          },
        ],
      },
    ];
    expect(encodeLintResults(results)).toBe(
      [
        "[",
        "  {",
        '    "function": "public.f1",',
        '    "issues": [',
        "      {",
        '        "level": "error",',
        '        "message": "record \\"r\\" has no field \\"c\\"",',
        '        "statement": {',
        '          "lineNumber": "6",',
        '          "text": "RAISE"',
        "        },",
        '        "context": "SQL expression \\"r.c\\"",',
        '        "sqlState": "42703"',
        "      }",
        "    ]",
        "  }",
        "]",
        "",
      ].join("\n"),
    );
  });
});
