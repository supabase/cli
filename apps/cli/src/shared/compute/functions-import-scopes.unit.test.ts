import { BunPath } from "@effect/platform-bun";
import { Effect, Path } from "effect";
import { describe, expect, it } from "vitest";
import {
  parseImportMap,
  scopesForFunction,
  withImportScopes,
  withoutImportScopes,
} from "./functions-import-scopes.ts";

const posix = Effect.runSync(Effect.provide(Path.Path, BunPath.layerPosix));

const parse = (text: string) => {
  const document = parseImportMap(text);
  if (document === undefined) {
    throw new Error("expected an import map");
  }
  return document;
};

describe("scopesForFunction", () => {
  it("scopes a function's imports to its own directory so neighbours keep their own mapping", () => {
    const a = scopesForFunction(
      posix,
      "a",
      "functions/a/deno.json",
      parse(`{"imports":{"lib":"npm:ms@1"}}`),
    );
    const b = scopesForFunction(
      posix,
      "b",
      "functions/b/deno.json",
      parse(`{"imports":{"lib":"npm:ms@2"}}`),
    );

    expect(a).toEqual({ "./functions/a/": { lib: "npm:ms@1" } });
    expect(b).toEqual({ "./functions/b/": { lib: "npm:ms@2" } });
  });

  it("rebases relative values from the map's directory to the compute root", () => {
    const scopes = scopesForFunction(
      posix,
      "a",
      "functions/a/deno.json",
      parse(
        `{"imports":{"@/":"./src/","shared":"../shared/mod.ts","jsr":"jsr:@std/path@1","url":"https://esm.sh/x"}}`,
      ),
    );

    expect(scopes["./functions/a/"]).toEqual({
      "@/": "./functions/a/src/",
      shared: "./functions/shared/mod.ts",
      jsr: "jsr:@std/path@1",
      url: "https://esm.sh/x",
    });
  });

  it("applies a shared import map to each function that records it", () => {
    const shared = parse(`{"imports":{"utils":"./utils.ts"}}`);

    expect(scopesForFunction(posix, "a", "functions/import_map.json", shared)).toEqual({
      "./functions/a/": { utils: "./functions/utils.ts" },
    });
  });

  it("keeps a map's own scopes, rebased", () => {
    const scopes = scopesForFunction(
      posix,
      "a",
      "functions/a/deno.json",
      parse(`{"scopes":{"./vendor/":{"dep":"./vendor/dep.ts"}}}`),
    );

    expect(scopes).toEqual({ "./functions/a/vendor/": { dep: "./functions/a/vendor/dep.ts" } });
  });

  it("produces nothing for a config with no import map fields", () => {
    expect(scopesForFunction(posix, "a", "functions/a/deno.json", parse(`{"tasks":{}}`))).toEqual(
      {},
    );
  });
});

describe("parseImportMap", () => {
  it("reads comments and trailing commas, as deno.jsonc allows", () => {
    expect(parseImportMap(`{ // pinned\n "imports": { "x": "./x.ts", }, }`)?.imports).toEqual({
      x: "./x.ts",
    });
  });

  it("rejects text that is not a config document", () => {
    expect(parseImportMap("not json")).toBeUndefined();
    expect(parseImportMap(`{"imports":{"x":1}}`)).toBeUndefined();
  });
});

describe("withImportScopes", () => {
  it("adds scopes beside the template's imports without touching them", () => {
    const merged = JSON.parse(
      withImportScopes(`{"imports":{"root":"npm:root@1"}}`, {
        "./functions/a/": { lib: "npm:ms@1" },
      }),
    );

    expect(merged).toEqual({
      imports: { root: "npm:root@1" },
      scopes: { "./functions/a/": { lib: "npm:ms@1" } },
    });
  });

  it("returns the template unchanged when there is nothing to add", () => {
    const template = `{"imports":{}}`;

    expect(withImportScopes(template, {})).toBe(template);
  });
});

describe("withoutImportScopes", () => {
  const config = JSON.stringify({
    imports: { shared: "npm:shared@1" },
    scopes: {
      "./functions/a/": { lib: "npm:ms@1" },
      "./functions/a-b/": { lib: "npm:ms@2" },
      "./vendor/": { lib: "npm:ms@3" },
    },
  });

  it("drops only the scopes under the named functions' directories", () => {
    const result: unknown = JSON.parse(withoutImportScopes(config, ["a"]));

    expect(result).toEqual({
      imports: { shared: "npm:shared@1" },
      scopes: { "./functions/a-b/": { lib: "npm:ms@2" }, "./vendor/": { lib: "npm:ms@3" } },
    });
  });

  it("omits the scopes field once none are left", () => {
    const only = JSON.stringify({ scopes: { "./functions/a/": { lib: "npm:ms@1" } } });

    expect(JSON.parse(withoutImportScopes(only, ["a"]))).toEqual({});
  });

  it("returns the config untouched when no scope belongs to the functions", () => {
    expect(withoutImportScopes(config, ["zzz"])).toBe(config);
  });
});
