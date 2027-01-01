import { describe, expect, test, vi } from "vitest";

import { dockerfileImageFor, renderDockerfile } from "./render-service-dockerfile.ts";

// A minimal fixture catalog covering every slim-capable alias, so `renderDockerfile`'s
// one-line-per-alias check is satisfied by default; each test only mutates what it's
// exercising. `vi.mock` factories are hoisted above every other top-level statement, so the
// fixture pins are built inline here rather than imported from an outer module.
vi.mock("@supabase/stack/internal/artifacts", (importOriginal) => {
  const nativePin = { archive: "a".repeat(64), manifest: "b".repeat(64) };
  const natives = { "darwin-arm64": nativePin, "linux-amd64": nativePin, "linux-arm64": nativePin };
  const pin = (sourceService: string, upstreamImage: string, isDefault: boolean) => ({
    service: sourceService,
    sourceService,
    isDefault,
    pin: {
      upstreamVersion: upstreamImage.split(":").at(-1),
      revision: 0,
      image: `ghcr.io/supabase/cli/${sourceService}:fixture-r0@sha256:${"c".repeat(64)}`,
      upstreamImage,
      natives,
    },
  });
  return importOriginal<typeof import("@supabase/stack/internal/artifacts")>().then((actual) => ({
    ...actual,
    catalogPins: () => [
      pin("postgres", "supabase/postgres:17.0.0", true),
      pin("postgres", "supabase/postgres:15.0.0", false),
      pin("postgres", "supabase/postgres:17.0.0-orioledb", false),
      pin("mailpit", "axllent/mailpit:v1.0.0", true),
      pin("postgrest", "postgrest/postgrest:v1.0.0", true),
      pin("pgmeta", "supabase/postgres-meta:v1.0.0", true),
      pin("studio", "supabase/studio:1.0.0", true),
      pin("imgproxy", "ghcr.io/imgproxy/imgproxy:v1.0.0", true),
      pin("edge-runtime", "supabase/edge-runtime:v1.0.0", true),
      pin("vector", "timberio/vector:1.0.0-alpine", true),
      pin("pooler", "supabase/supavisor:1.0.0", true),
      pin("auth", "supabase/gotrue:v1.0.0", true),
      pin("realtime", "supabase/realtime:v1.0.0", true),
      pin("storage", "supabase/storage-api:v1.0.0", true),
      pin("analytics", "supabase/logflare:1.0.0", true),
    ],
  }));
});

/** A minimal template with every slim-capable alias, plus kong (hand-managed). */
function baseTemplate(overrides: Readonly<Record<string, string>> = {}): string {
  const lines: Readonly<Record<string, string>> = {
    pg: "FROM supabase/postgres AS pg",
    pg15: "FROM supabase/postgres AS pg15",
    mailpit: "FROM axllent/mailpit AS mailpit",
    postgrest: "FROM postgrest/postgrest AS postgrest",
    pgmeta: "FROM supabase/postgres-meta AS pgmeta",
    studio: "FROM supabase/studio AS studio",
    imgproxy: "FROM darthsim/imgproxy AS imgproxy",
    edgeruntime: "FROM supabase/edge-runtime AS edgeruntime",
    vector: "FROM timberio/vector AS vector",
    supavisor: "FROM supabase/supavisor AS supavisor",
    gotrue: "FROM supabase/gotrue AS gotrue",
    realtime: "FROM supabase/realtime AS realtime",
    storage: "FROM supabase/storage-api AS storage",
    logflare: "FROM supabase/logflare AS logflare",
    kong: "FROM library/kong:2.8.1 AS kong",
  };
  const merged = { ...lines, ...overrides };
  return `# hand-authored header\n${Object.values(merged).join("\n")}\n# hand-authored footer\n`;
}

describe("renderDockerfile: pin selection", () => {
  test("pg takes the default pin and pg15 the additional stock pin; an OrioleDB pin has no alias", () => {
    const rendered = renderDockerfile(baseTemplate());
    expect(rendered).toContain("FROM supabase/postgres:17.0.0 AS pg\n");
    expect(rendered).toContain("FROM supabase/postgres:15.0.0 AS pg15\n");
    expect(rendered).not.toContain("orioledb");
  });
});

describe("renderDockerfile: repository rule", () => {
  test("adds the pin's tag to the template's repository", () => {
    const rendered = renderDockerfile(baseTemplate());
    expect(rendered).toContain("FROM supabase/gotrue:v1.0.0 AS gotrue\n");
  });

  test("fails loudly when the template's repository no longer matches the catalog's, for a non-overridden alias", () => {
    expect(() =>
      renderDockerfile(baseTemplate({ gotrue: "FROM some-other-org/gotrue AS gotrue" })),
    ).toThrow(/gotrue.*repository/i);
  });

  test("tolerates imgproxy's documented repository mismatch (the allowlisted override)", () => {
    const rendered = renderDockerfile(baseTemplate());
    // Catalog upstreamImage repo is ghcr.io/imgproxy/imgproxy; the Dockerfile keeps darthsim.
    expect(rendered).toContain("FROM darthsim/imgproxy:v1.0.0 AS imgproxy\n");
  });

  test("still fails loudly when imgproxy's template repository drifts from its override entry", () => {
    expect(() =>
      renderDockerfile(baseTemplate({ imgproxy: "FROM some-other-org/imgproxy AS imgproxy" })),
    ).toThrow(/imgproxy.*REPOSITORY_OVERRIDES/i);
  });

  test("dockerfileImageFor names the image the Dockerfile pulls, not the pin, for imgproxy", () => {
    expect(dockerfileImageFor("imgproxy", "ghcr.io/imgproxy/imgproxy:v3.27.0")).toBe(
      "darthsim/imgproxy:v3.27.0",
    );
    expect(dockerfileImageFor("auth", "supabase/gotrue:v2.199.0")).toBe("supabase/gotrue:v2.199.0");
  });
});

describe("renderDockerfile: line preservation", () => {
  test("fails when a slim-capable alias has no line", () => {
    const withoutPg15 = baseTemplate().replace("FROM supabase/postgres AS pg15\n", "");
    expect(() => renderDockerfile(withoutPg15)).toThrow(/no template line.*pg15/);
  });

  test("fails when a slim-capable alias carries a tag, even beside its untagged line", () => {
    const tagged = "FROM supabase/gotrue:v9.9.9 AS gotrue";
    expect(() => renderDockerfile(baseTemplate({ gotrue: tagged }))).toThrow(/gotrue.*v9\.9\.9/);
    expect(() => renderDockerfile(`${tagged}\n${baseTemplate()}`)).toThrow(/gotrue.*v9\.9\.9/);
  });

  test("fails when an alias without a slim pin has no tag", () => {
    expect(() => renderDockerfile(baseTemplate({ kong: "FROM library/kong AS kong" }))).toThrow(
      /kong.*needs a tag/,
    );
  });

  test("leaves non-slim-capable lines (kong) and comments byte-for-byte untouched", () => {
    const rendered = renderDockerfile(baseTemplate());
    expect(rendered).toContain("FROM library/kong:2.8.1 AS kong");
    expect(rendered).toContain("# hand-authored header");
    expect(rendered).toContain("# hand-authored footer");
  });
});
