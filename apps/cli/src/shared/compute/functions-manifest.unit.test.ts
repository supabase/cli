import { BunPath } from "@effect/platform-bun";
import { Effect, Path } from "effect";
import { describe, expect, it } from "vitest";
import { buildFunctionsManifest, entrypointFor, importMapFor } from "./functions-manifest.ts";

const posix = Effect.runSync(Effect.provide(Path.Path, BunPath.layerPosix));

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

  it("sorts by slug and records an import map only for functions that resolved one", () => {
    const manifest = buildFunctionsManifest([remote("zeta"), remote("alpha")], {
      alpha: "functions/alpha/deno.json",
    });

    expect(Object.keys(manifest.functions)).toEqual(["alpha", "zeta"]);
    expect(manifest.functions["alpha"]?.import_map_path).toBe("functions/alpha/deno.json");
    expect(manifest.functions["zeta"]).not.toHaveProperty("import_map_path");
  });

  describe("importMapFor", () => {
    const bundled = "file:///tmp/user_fn_abc_1/source/supabase/functions/public-access";

    it("rebases the bundler's temporary path onto the downloaded function directory", () => {
      expect(
        importMapFor(
          posix,
          remote("public-access", {
            entrypoint_path: `${bundled}/index.ts`,
            import_map_path: `${bundled}/deno.json`,
          }),
        ),
      ).toBe("functions/public-access/deno.json");
    });

    it("places a map shared by every function next to them", () => {
      expect(
        importMapFor(
          posix,
          remote("a", {
            entrypoint_path: `${bundled}/index.ts`,
            import_map_path: "file:///tmp/user_fn_abc_1/source/supabase/functions/import_map.json",
          }),
        ),
      ).toBe("functions/import_map.json");
    });

    it("ignores a map that would land outside the functions directory", () => {
      expect(
        importMapFor(
          posix,
          remote("a", {
            entrypoint_path: `${bundled}/index.ts`,
            import_map_path: "file:///tmp/elsewhere/deno.json",
          }),
        ),
      ).toBeUndefined();
    });

    it("has nothing to rebase when none is recorded", () => {
      expect(importMapFor(posix, remote("a", { import_map_path: null }))).toBeUndefined();
    });
  });
});
