import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import artifactPins from "./artifact-pins.json" with { type: "json" };
import { ArtifactPin, slimImageMirrors } from "./Artifacts.ts";

const UPSTREAM_REPOSITORIES: Record<keyof typeof artifactPins, string> = {
  postgres: "supabase/postgres",
  postgrest: "postgrest/postgrest",
  auth: "supabase/gotrue",
  realtime: "supabase/realtime",
  storage: "supabase/storage-api",
  imgproxy: "ghcr.io/imgproxy/imgproxy",
  "edge-runtime": "supabase/edge-runtime",
  studio: "supabase/studio",
  pgmeta: "supabase/postgres-meta",
  mailpit: "axllent/mailpit",
  analytics: "supabase/logflare",
  vector: "timberio/vector",
  pooler: "supabase/supavisor",
};

// artifact-pins.json has no code owner, so this is what stops a bump from pointing a service elsewhere.
it.each(Object.entries(artifactPins))("pins %s to its own images", (service, entry) => {
  const pins = [entry.default, ...entry.additional].map((pin) =>
    Schema.decodeSync(ArtifactPin)(pin, { onExcessProperty: "error" }),
  );
  for (const pin of pins) {
    const [image, digest] = pin.image.split("@sha256:");
    expect(image).toBe(`ghcr.io/supabase/cli/${service}:${pin.upstreamVersion}-r${pin.revision}`);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const [repository, tag] = pin.upstreamImage.split(":");
    expect(repository).toBe(UPSTREAM_REPOSITORIES[service as keyof typeof artifactPins]);
    // Some upstreams drop the `v` or add a variant suffix.
    expect(tag).toContain(pin.upstreamVersion.replace(/^v/, ""));
    for (const { archive, manifest } of Object.values(pin.natives)) {
      expect(archive).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest).toMatch(/^[0-9a-f]{64}$/);
    }
  }
  expect(new Set(pins.map((pin) => pin.upstreamVersion)).size).toBe(pins.length);
});

it("rewrites a GHCR catalog image onto ECR Public and keeps the tag and digest", () => {
  expect(
    slimImageMirrors(
      "ghcr.io/supabase/cli/postgres:17.6.1.173@sha256:1581c433d71a48a81e356a3ed2d4aa5ecfc8fc0465ea98661da7a88023317dcf",
    ),
  ).toEqual([
    "public.ecr.aws/supabase/cli/postgres:17.6.1.173@sha256:1581c433d71a48a81e356a3ed2d4aa5ecfc8fc0465ea98661da7a88023317dcf",
  ]);
});

it("returns no mirror for an image outside the slim catalog registry", () => {
  expect(slimImageMirrors("public.ecr.aws/supabase/postgres:17.6.1.173")).toEqual([]);
});
