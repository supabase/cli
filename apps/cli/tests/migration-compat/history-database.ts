import { Data, Effect, FileSystem, Path, Schedule, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class FixtureCommandError extends Data.TaggedError("FixtureCommandError")<{ message: string }> {}

/** Private Unix socket only. Never accept a connection string or inherited PG settings. */
export const historyDatabase = Effect.fn("MigrationCompat.historyDatabase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Keep the pathname below the Unix-domain socket limit even on macOS.
  const socket = yield* fs.makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: "migration-history-",
  });
  const data = path.join(socket, "db");
  const run = Effect.fnUntraced(
    function* (command: ChildProcess.Command) {
      const child = yield* spawner.spawn(command);
      const [code, stdout, stderr] = yield* Effect.all(
        [
          child.exitCode,
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
        ],
        { concurrency: "unbounded" },
      );
      if (code !== 0)
        return yield* new FixtureCommandError({
          message: `PostgreSQL fixture command exited ${code}: ${stderr}`,
        });
      return stdout;
    },
    Effect.scoped,
    Effect.timeout("15 seconds"),
  );
  const options = { stdin: "ignore", forceKillAfter: "1 second" } as const;
  const bin = (yield* run(ChildProcess.make("pg_config", ["--bindir"], options))).trim();
  const env = { HOME: socket, LC_ALL: "C", PATH: bin };
  const command = (exe: string, args: string[]) =>
    ChildProcess.make(path.join(bin, exe), args, { ...options, extendEnv: false, env });
  yield* run(
    command("initdb", ["-D", data, "-U", "postgres", "--auth=trust", "--no-sync", "--no-locale"]),
  );
  // Own the server before checking readiness so a failed check also stops it.
  yield* spawner.spawn(
    ChildProcess.make(
      path.join(bin, "postgres"),
      ["-D", data, "-k", socket, "-c", "listen_addresses=", "-p", "5432"],
      {
        ...options,
        extendEnv: false,
        env,
        killSignal: "SIGINT",
        stdout: "ignore",
        stderr: "inherit",
      },
    ),
  );
  const connection = ["-h", socket, "-p", "5432", "-U", "postgres", "-d", "postgres"];
  yield* run(command("pg_isready", connection)).pipe(
    Effect.retry({ times: 100, schedule: Schedule.spaced("100 millis") }),
    Effect.timeout("10 seconds"),
  );
  const sql = (statement: string) =>
    run(command("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", ...connection, "-c", statement]));
  return {
    socket,
    sql,
    url: `postgresql://postgres@localhost/postgres?host=${socket}&sslmode=disable`,
  };
});
