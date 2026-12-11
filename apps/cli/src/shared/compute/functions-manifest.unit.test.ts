import { BunPath } from "@effect/platform-bun";
import { Effect, Path } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildFunctionsManifest,
  decodeFunctionsManifest,
  encodeFunctionsManifest,
  entrypointFor,
  importMapFor,
  mergeFunctionsManifest,
  withoutFunctions,
} from "./functions-manifest.ts";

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

describe("functions manifest editing", () => {
  const manifest = buildFunctionsManifest([remote("b"), remote("d")]);

  it("round-trips through the file format", () => {
    expect(decodeFunctionsManifest(encodeFunctionsManifest(manifest))).toEqual(manifest);
  });

  it("reads nothing from a file that is not a manifest", () => {
    expect(decodeFunctionsManifest("not json")).toBeUndefined();
    expect(decodeFunctionsManifest(`{"functions":{"a":{}}}`)).toBeUndefined();
  });

  it("merges by slug with the added entry winning, kept sorted", () => {
    const merged = mergeFunctionsManifest(
      manifest,
      buildFunctionsManifest([remote("a"), remote("d", { version: 9 })]),
    );

    expect(Object.keys(merged.functions)).toEqual(["a", "b", "d"]);
    expect(merged.functions["d"]?.version).toBe(9);
  });

  it("removes only the named functions", () => {
    expect(Object.keys(withoutFunctions(manifest, ["b"]).functions)).toEqual(["d"]);
  });
});
