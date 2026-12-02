import { describe, expect, it } from "vitest";
import { buildFunctionsManifest, entrypointFor } from "./functions-manifest.ts";

const remote = (slug: string, overrides = {}) => ({
  slug,
  name: slug,
  status: "ACTIVE",
  version: 1,
  ...overrides,
});

describe("functions manifest", () => {
  it("places the entrypoint under the function's own directory by file name", () => {
    expect(entrypointFor(remote("a", { entrypoint_path: "file:///src/handler.ts" }))).toBe(
      "functions/a/handler.ts",
    );
    expect(entrypointFor(remote("b", { entrypoint_path: "C:\\src\\index.ts" }))).toBe(
      "functions/b/index.ts",
    );
  });

  it("serves a function with verification on unless it recorded otherwise", () => {
    const manifest = buildFunctionsManifest([
      remote("open", { verify_jwt: false }),
      remote("unset"),
    ]);

    expect(manifest.functions["open"]?.verify_jwt).toBe(false);
    expect(manifest.functions["unset"]?.verify_jwt).toBe(true);
  });

  it("sorts by slug and keeps an import map only when one is set", () => {
    const manifest = buildFunctionsManifest([
      remote("zeta"),
      remote("alpha", { import_map_path: "import_map.json" }),
    ]);

    expect(Object.keys(manifest.functions)).toEqual(["alpha", "zeta"]);
    expect(manifest.functions["alpha"]?.import_map_path).toBe("import_map.json");
    expect(manifest.functions["zeta"]).not.toHaveProperty("import_map_path");
  });
});
