/**
 * Keeps vendor/effect at the Effect release the pnpm-workspace.yaml catalog pins.
 * Usage: bun tools/vendor-effect.ts [sync|check]
 */

import { BunServices } from "@effect/platform-bun";
import { Array as Arr, Console, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { YAML } from "bun";
import process from "node:process";

const EFFECT_REPOSITORY = "https://github.com/Effect-TS/effect.git";
const VENDOR_DIR = "vendor/effect";
const EXECUTABLE_MODE = "100755";
const CHMOD_BATCH_SIZE = 100;

class VendorEffectError extends Schema.TaggedError<
  VendorEffectError,
  { readonly brand: unique symbol }
>()("VendorEffectError", { message: Schema.String }) {}

class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  { message: Schema.String },
) {}

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const fail = (message: string) => new VendorEffectError({ message });

const foreignFailure = (cause: unknown) => fail(describe(cause));

const Workspace = Schema.Struct({ catalog: Schema.Struct({ effect: Schema.String }) });
const PackageManifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

const run = Effect.fn("VendorEffect.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  yield* Effect.annotateCurrentSpan({ command, args: args.slice(0, 3).join(" ") });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const label = `${command} ${args.slice(0, 2).join(" ")}`;
  return yield* Effect.gen(function* () {
    const handle = yield* spawner
      .spawn(ChildProcess.make(command, args, { cwd }))
      .pipe(Effect.mapError(foreignFailure));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.mapError(foreignFailure));
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
      return yield* fail(`\`${label}\` exited with code ${exitCode}: ${stderr.trim()}`);
    }
    return stdout;
  }).pipe(Effect.scoped);
});

const catalogVersion = Effect.fn("VendorEffect.catalogVersion")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  const parsed = yield* Effect.try({ try: () => YAML.parse(text), catch: describe });
  const workspace = yield* Schema.decodeUnknownEffect(Workspace)(parsed);
  return workspace.catalog.effect;
});

const vendoredVersion = Effect.fn("VendorEffect.vendoredVersion")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = path.join(repoRoot, VENDOR_DIR, "packages", "effect", "package.json");
  if (!(yield* fs.exists(manifest))) return undefined;
  const text = yield* fs.readFileString(manifest);
  return (yield* Schema.decodeEffect(PackageManifest)(text)).version;
});

const check = Effect.fn("VendorEffect.check")(function* (repoRoot: string, pinned: string) {
  const found = yield* vendoredVersion(repoRoot);
  if (found !== pinned) {
    return yield* fail(
      `${VENDOR_DIR} is Effect ${found ?? "(missing)"}, but the catalog pins ${pinned}. Run \`pnpm vendor:effect\` and commit the result.`,
    );
  }
});

const sync = Effect.fn("VendorEffect.sync")(function* (repoRoot: string, version: string) {
  yield* Effect.annotateCurrentSpan({ version });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A shallow fetch into this repository would mark it shallow, so fetch into a scratch one.
  const scratch = yield* fs.makeTempDirectoryScoped();
  const tarball = path.join(scratch, "effect.tar");

  yield* run("git", ["init", "-q"], scratch);
  yield* run(
    "git",
    ["fetch", "--depth", "1", "--no-tags", EFFECT_REPOSITORY, `refs/tags/effect@${version}`],
    scratch,
  );
  yield* run("git", ["archive", `--prefix=${VENDOR_DIR}/`, "-o", tarball, "FETCH_HEAD"], scratch);
  const upstreamTree = (yield* run("git", ["rev-parse", "FETCH_HEAD^{tree}"], scratch)).trim();
  const listing = yield* run("git", ["ls-tree", "-r", "-z", "FETCH_HEAD"], scratch);

  yield* run("git", ["rm", "-rq", "--ignore-unmatch", VENDOR_DIR], repoRoot);
  yield* fs.remove(path.join(repoRoot, VENDOR_DIR), { recursive: true, force: true });
  yield* run("tar", ["-xf", tarball], repoRoot);
  yield* run("git", ["add", "-A", "-f", VENDOR_DIR], repoRoot);

  // `git add` ignores the executable bit when core.filemode is false.
  const executables = listing
    .split("\0")
    .filter((entry) => entry.startsWith(`${EXECUTABLE_MODE} `))
    .map((entry) => `${VENDOR_DIR}/${entry.slice(entry.indexOf("\t") + 1)}`);
  yield* Effect.annotateCurrentSpan({ executables: executables.length });
  for (const batch of Arr.chunksOf(executables, CHMOD_BATCH_SIZE)) {
    yield* run("git", ["update-index", "--chmod=+x", "--", ...batch], repoRoot);
  }

  const vendoredTree = (yield* run(
    "git",
    ["write-tree", `--prefix=${VENDOR_DIR}/`],
    repoRoot,
  )).trim();
  if (vendoredTree !== upstreamTree) {
    return yield* fail(`${VENDOR_DIR} does not match the upstream effect@${version} tree.`);
  }
}, Effect.scoped);

const main = Effect.fn("VendorEffect.main")(function* (mode: string) {
  if (mode !== "sync" && mode !== "check") {
    return yield* new UsageError({ message: "Usage: bun tools/vendor-effect.ts [sync|check]" });
  }
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dir, "..");
  const version = yield* catalogVersion(repoRoot).pipe(
    Effect.mapError((error) =>
      fail(
        `Could not read the effect version from the pnpm-workspace.yaml catalog: ${describe(error)}`,
      ),
    ),
  );
  yield* mode === "sync" ? sync(repoRoot, version) : check(repoRoot, version);
});

process.exit(
  await Effect.runPromise(
    main(process.argv[2] ?? "sync").pipe(
      Effect.as(0),
      Effect.catch((error) =>
        Console.error(error.message).pipe(Effect.as(error._tag === "UsageError" ? 2 : 1)),
      ),
      Effect.provide(BunServices.layer),
    ),
  ),
);
