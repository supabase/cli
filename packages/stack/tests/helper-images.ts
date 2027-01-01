import { Effect, FileSystem, Path } from "effect";

// Non-catalog images the engine integration suites run. CI pulls them with the catalog images
// (`prepare:test-artifacts --test-images`) so no test pulls one inside its own deadline.

/** BusyBox, which test cleanup runs to delete root-owned files under a bind mount. */
export const busyboxImage = "docker.io/library/busybox:1.36";

/** The Debian helper the Sweep and container-shutdown tests run as a long-lived container. */
export const debianHelperImage =
  "public.ecr.aws/docker/library/debian:bookworm-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251";

/** The Bun slim image the Container tests run, at the repository's pinned Bun version. */
export const bunSlimImage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(new URL("../../../.bun-version", import.meta.url));
  const version = yield* fs.readFileString(file);
  return `docker.io/oven/bun:${version.trim()}-slim`;
});
