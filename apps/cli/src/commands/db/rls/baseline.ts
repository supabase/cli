import { Effect, FileSystem, Path } from "effect";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { collectText } from "../../../command-internal/container-cli.ts";
import { problem } from "./intent.ts";

const git = Effect.fn("DbRls.resolveRevision")(function* (workdir: string, args: string[]) {
  const spawner = yield* ChildProcessSpawner;
  const invalid = () =>
    problem(
      "invalid_revision",
      "Use an existing local Git revision, or pass a snapshot file path.",
    );
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const process = yield* spawner.spawn(
        ChildProcess.make("git", ["--no-replace-objects", "rev-parse", ...args], {
          cwd: workdir,
          env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" },
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        }),
      );
      const [code, output] = yield* Effect.all([process.exitCode, collectText(process.stdout)], {
        concurrency: 2,
      });
      return code === 0 ? output.replace(/\r?\n$/, "") : "";
    }),
  ).pipe(Effect.mapError(invalid));
  if (!result || /[\r\n]/.test(result)) return yield* Effect.fail(invalid());
  return result;
});

export const resolveSnapshot = Effect.fn("DbRls.resolveSnapshot")(function* (
  workdir: string,
  input: string,
  write: boolean,
) {
  const path = yield* Path.Path;
  if (
    write
      ? input !== "@HEAD"
      : path.isAbsolute(input) ||
        input.startsWith(".") ||
        input.endsWith(".json") ||
        input.includes("\\") ||
        (input.includes("/") && !input.startsWith("@"))
  )
    return { file: input, revision: null };
  const ref = write ? "HEAD" : input.replace(/^@/, "");
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes(".."))
    return yield* Effect.fail(
      problem("invalid_revision", "Use a local branch, tag or commit hash."),
    );
  const revision = yield* git(workdir, ["--verify", "--end-of-options", ref + "^{commit}"]);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision))
    return yield* Effect.fail(problem("invalid_revision", "Could not resolve the local commit."));
  const root = yield* git(workdir, ["--path-format=absolute", "--git-common-dir"]);
  if (!path.isAbsolute(root))
    return yield* Effect.fail(
      problem("invalid_repository", "Cannot locate the repository metadata directory."),
    );
  const directory = path.join(root, "supabase", "rls-check");
  if (write) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          problem("snapshot_write_error", "Cannot create the local snapshot directory."),
        ),
      );
  }
  return { file: path.join(directory, revision + ".json"), revision };
});
