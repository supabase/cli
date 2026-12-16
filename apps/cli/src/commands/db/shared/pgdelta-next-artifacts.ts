import { Clock, DateTime, Effect, type FileSystem, Option, type Path, Schema } from "effect";

import { usesStackState } from "../../../command-internal/stack-backend.ts";
import type {
  PgDeltaNextDiagnostic,
  PgDeltaNextOperation,
} from "./pgdelta-next-adapter.service.ts";

export interface PgDeltaNextDebugArtifacts {
  readonly sourceSnapshot?: string;
  readonly desiredSnapshot?: string;
  readonly plan?: string;
  readonly diagnostics?: ReadonlyArray<PgDeltaNextDiagnostic>;
}

/** Explicit cache/artifact generation for the bundled pg-delta implementation. */
export function pgDeltaNextTempPath(path: Path.Path, pgdeltaDir: string): string {
  return path.join(pgdeltaDir, "v2");
}

const DEBUG_BUNDLE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PROJECT_HASH = /^[0-9a-f]{16}$/u;

/* Stack scratch is CLI-owned with one dir per project hash, so removed worktrees are swept too. */
export const pruneDebugBundles = Effect.fn("PgDeltaNextArtifacts.prune")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  pgdeltaDir: string,
) {
  /* Legacy scratch sits inside the checkout, where a committed symlink can redirect the delete. */
  if (!(yield* usesStackState)) return;
  const cutoff = (yield* Clock.currentTimeMillis) - DEBUG_BUNDLE_MAX_AGE_MS;
  const list = (dir: string) =>
    fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const shared = path.dirname(pgdeltaDir);
  const home = path.dirname(path.dirname(shared));
  /* Expects <SUPABASE_HOME>/tmp/pgdelta/<hash>; skips other layouts and symlink-redirected roots. */
  if (shared !== path.join(home, "tmp", "pgdelta")) return;
  const realHome = yield* fs.realPath(home).pipe(Effect.option);
  if (Option.isNone(realHome)) return;
  const projects = (yield* list(shared))
    .filter((name) => PROJECT_HASH.test(name))
    .map((hash) => path.join(shared, hash));
  for (const project of projects) {
    for (const root of [
      path.join(project, "debug"),
      path.join(pgDeltaNextTempPath(path, project), "debug"),
    ]) {
      const realRoot = yield* fs.realPath(root).pipe(Effect.option);
      if (!Option.contains(realRoot, path.join(realHome.value, path.relative(home, root)))) {
        continue;
      }
      for (const name of yield* list(root)) {
        const bundle = path.join(root, name);
        yield* fs.stat(bundle).pipe(
          Effect.flatMap((info) =>
            info.type === "Directory" &&
            Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)
              ? fs.remove(bundle, { recursive: true })
              : Effect.void,
          ),
          Effect.ignore,
        );
      }
    }
  }
});

const PrettyJsonString = Schema.fromJsonString(Schema.Unknown, { space: 2 });

/** Millisecond-resolution id so multiple operations in one command do not collide. */
export function formatPgDeltaNextDebugId(millis: number, operation: PgDeltaNextOperation): string {
  const digits = DateTime.formatIso(DateTime.makeUnsafe(millis)).replace(/\D/gu, "").slice(0, 17);
  return `${digits.slice(0, 8)}-${digits.slice(8, 14)}-${digits.slice(14)}-${operation}`;
}

interface PgDeltaNextArtifactMetadata {
  readonly version: 1;
  readonly generation: "v2";
  readonly implementation: "next";
  readonly operation: PgDeltaNextOperation;
  readonly cacheReusable: false;
  readonly files: ReadonlyArray<string>;
}

/**
 * Writes bundled-engine debug data below the v2 generation. These files are
 * diagnostics only: they are never considered catalog-cache inputs.
 */
export const savePgDeltaNextDebugArtifacts = Effect.fn("PgDeltaNextArtifacts.save")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  pgdeltaDir: string,
  id: string,
  operation: PgDeltaNextOperation,
  artifacts: PgDeltaNextDebugArtifacts,
) {
  const debugDir = path.join(pgDeltaNextTempPath(path, pgdeltaDir), "debug", id);
  yield* fs.makeDirectory(debugDir, { recursive: true });

  const files: Array<string> = [];
  const write = Effect.fnUntraced(function* (name: string, contents: string | undefined) {
    if (contents === undefined || contents.length === 0) return;
    yield* fs.writeFileString(path.join(debugDir, name), contents);
    files.push(name);
  });

  yield* write("source-snapshot.json", artifacts.sourceSnapshot);
  yield* write("desired-snapshot.json", artifacts.desiredSnapshot);
  yield* write("plan.json", artifacts.plan);
  if (artifacts.diagnostics !== undefined) {
    const diagnostics = yield* Schema.encodeEffect(PrettyJsonString)(artifacts.diagnostics);
    yield* write("diagnostics.json", `${diagnostics}\n`);
  }

  const metadata: PgDeltaNextArtifactMetadata = {
    version: 1,
    generation: "v2",
    implementation: "next",
    operation,
    cacheReusable: false,
    files: [...files].sort(),
  };
  const serializedMetadata = yield* Schema.encodeEffect(PrettyJsonString)(metadata);
  yield* fs.writeFileString(path.join(debugDir, "metadata.json"), `${serializedMetadata}\n`);
  yield* pruneDebugBundles(fs, path, pgdeltaDir);
  return debugDir;
});
