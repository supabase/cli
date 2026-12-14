import { describe, expect, it } from "vitest";

import { planPreload, preloadLibraryName } from "./preload.ts";

describe("preloadLibraryName", () => {
  it("reads the library from every spelling the server keeps", () => {
    for (const entry of [
      "pg_net",
      " pg_net ",
      '"pg_net"',
      "'pg_net'",
      "$libdir/pg_net",
      "pg_net.so",
      "$libdir/pg_net.dylib",
      '"$libdir/pg_net.so"',
      " '$libdir/pg_net.so' ",
    ])
      expect(preloadLibraryName(entry)).toBe("pg_net");
  });
});

describe("planPreload", () => {
  const build = { shared: "pg_stat_statements, plpgsql_check, pg_net", session: "supautils" };

  it("passes an untouched shared list through verbatim and leaves session alone", () => {
    expect(planPreload(build, { excluded: [], plpgsqlCheckSession: false }, ["supautils"])).toEqual(
      {
        args: [
          "-c",
          "shared_preload_libraries=pg_stat_statements, plpgsql_check, pg_net,supautils",
        ],
        removed: [],
      },
    );
  });

  it("drops an excluded library from both lists, keeping the other entries as spelled", () => {
    expect(
      planPreload(
        { shared: build.shared, session: "supautils,'$libdir/plpgsql_check.so'" },
        { excluded: ["plpgsql_check", "pg_net"], plpgsqlCheckSession: false },
        [],
      ),
    ).toEqual({
      args: [
        "-c",
        "shared_preload_libraries=pg_stat_statements",
        "-c",
        "session_preload_libraries=supautils",
      ],
      removed: ["plpgsql_check", "pg_net"],
    });
  });

  it("moves a shipped plpgsql_check to session preload once", () => {
    expect(planPreload(build, { excluded: [], plpgsqlCheckSession: true }, []).args).toEqual([
      "-c",
      "shared_preload_libraries=pg_stat_statements,pg_net",
      "-c",
      "session_preload_libraries=supautils,plpgsql_check",
    ]);
    expect(
      planPreload(
        { shared: build.shared, session: "supautils,plpgsql_check" },
        { excluded: [], plpgsqlCheckSession: true },
        [],
      ).args,
    ).toEqual(["-c", "shared_preload_libraries=pg_stat_statements,pg_net"]);
  });
});
