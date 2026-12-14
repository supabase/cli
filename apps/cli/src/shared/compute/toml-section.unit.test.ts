import { describe, expect, test } from "vitest";
import { appendTomlSection, removeTomlTable, tomlKey } from "./toml-section.ts";

describe("appendTomlSection", () => {
  test("appends a new table to an existing file without disturbing it", () => {
    const before = `# my project
project_id = "demo"

[functions.hello]
verify_jwt = false
`;

    expect(appendTomlSection(before, "compute.api", { runtime: "node", size: "2gb" }))
      .toBe(`# my project
project_id = "demo"

[functions.hello]
verify_jwt = false

[compute.api]
runtime = "node"
size = "2gb"
`);
  });

  test("writes the table alone into an empty file", () => {
    expect(appendTomlSection("", "compute.api", { runtime: "deno" })).toBe(
      '[compute.api]\nruntime = "deno"\n',
    );
    expect(appendTomlSection("\n  \n", "compute.api", { runtime: "deno" })).toBe(
      '[compute.api]\nruntime = "deno"\n',
    );
  });

  test.each([
    ['project_id = "demo"', "no trailing newline"],
    ['project_id = "demo"\n', "one trailing newline"],
    ['project_id = "demo"\n\n\n', "several trailing newlines"],
  ])("separates the appended table with one blank line given %s", (before) => {
    expect(appendTomlSection(before, "compute.api", { runtime: "node" })).toBe(
      'project_id = "demo"\n\n[compute.api]\nruntime = "node"\n',
    );
  });

  test("escapes quotes and backslashes in values", () => {
    expect(appendTomlSection("", "compute.api", { source: 'pack"age\\api' })).toBe(
      '[compute.api]\nsource = "pack\\"age\\\\api"\n',
    );
  });

  test("escapes control characters in a written value", () => {
    const after = appendTomlSection("", "compute.api", { source: "packages/od\nd\tname" });

    expect(after).toContain('source = "packages/od\\nd\\tname"');
    expect(after).not.toContain("od\nd");
  });

  test("quotes a compute name that is not a bare key", () => {
    expect(appendTomlSection("", `compute.${tomlKey("my compute")}`, { runtime: "node" })).toBe(
      '[compute."my compute"]\nruntime = "node"\n',
    );
  });

  test("writes a number bare rather than quoting it", () => {
    expect(appendTomlSection("", "compute.api", { size: "2gb", instances: 3 })).toBe(
      '[compute.api]\nsize = "2gb"\ninstances = 3\n',
    );
  });

  test("writes a zero count, which is a real value rather than an absent one", () => {
    expect(appendTomlSection("", "compute.api", { instances: 0 })).toBe(
      "[compute.api]\ninstances = 0\n",
    );
  });

  test("writes a list of patterns as a single-line TOML array", () => {
    expect(appendTomlSection("", "compute.api", { exclude: [".env", "node_modules/*"] })).toBe(
      '[compute.api]\nexclude = [".env", "node_modules/*"]\n',
    );
  });

  test("escapes a quote inside a list entry", () => {
    expect(appendTomlSection("", "compute.api", { exclude: ['say"what'] })).toBe(
      '[compute.api]\nexclude = ["say\\"what"]\n',
    );
  });

  test("writes an empty list rather than dropping the key", () => {
    expect(appendTomlSection("", "compute.api", { exclude: [] })).toBe(
      "[compute.api]\nexclude = []\n",
    );
  });

  test("writes a header with no keys when there is nothing to set", () => {
    expect(appendTomlSection("", "compute.api", {})).toBe("[compute.api]\n");
  });
});

describe("tomlKey", () => {
  test("quotes only what TOML requires quoting", () => {
    expect(tomlKey("my-compute_1")).toBe("my-compute_1");
    expect(tomlKey("my compute")).toBe('"my compute"');
  });
});

describe("removeTomlTable", () => {
  const config = `# my project
project_id = "demo"

[functions.hello]
verify_jwt = false

[functions.hello.env]
KEY = "env(KEY)"

[functions.other]
verify_jwt = true
`;

  test("removes the table and its subtables, leaving the rest byte for byte", () => {
    expect(removeTomlTable(config, "functions", "hello")).toBe(`# my project
project_id = "demo"

[functions.other]
verify_jwt = true
`);
  });

  test("removes the last table in the file", () => {
    expect(removeTomlTable(config, "functions", "other")).toBe(`# my project
project_id = "demo"

[functions.hello]
verify_jwt = false

[functions.hello.env]
KEY = "env(KEY)"
`);
  });

  test("matches a quoted key and leaves a table whose name only starts with it", () => {
    const quoted = `[functions."hello"]\nverify_jwt = false\n\n[functions.hello-world]\nverify_jwt = true\n`;
    expect(removeTomlTable(quoted, "functions", "hello")).toBe(
      "[functions.hello-world]\nverify_jwt = true\n",
    );
  });

  test("leaves a key written as a dotted key in place", () => {
    const dotted = `[functions]\nhello.verify_jwt = false\n`;
    expect(removeTomlTable(dotted, "functions", "hello")).toBe(dotted);
  });

  test("keeps the comments directly above the next table", () => {
    const commented = `[functions.hello]\nverify_jwt = false\n\n# database settings\n# keep in sync\n[db]\nport = 54322\n`;
    expect(removeTomlTable(commented, "functions", "hello")).toBe(
      "# database settings\n# keep in sync\n[db]\nport = 54322\n",
    );
  });

  test("reads a bracketed line inside a multiline string as part of the value", () => {
    const multiline = `[functions.hello]\nstatic_files = """\n[label]/*.txt\n"""\n\n[functions.other]\nverify_jwt = true\n`;
    expect(removeTomlTable(multiline, "functions", "hello")).toBe(
      "[functions.other]\nverify_jwt = true\n",
    );
    const literal = `[functions.hello]\nnote = '''\n[x]\n'''\n[functions.other]\nverify_jwt = true\n`;
    expect(removeTomlTable(literal, "functions", "hello")).toBe(
      "[functions.other]\nverify_jwt = true\n",
    );
  });
});
