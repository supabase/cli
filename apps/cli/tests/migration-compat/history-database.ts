import { execFileSync } from "node:child_process";
import { Effect, FileSystem, Path } from "effect";

/** Private Unix socket only. Never accept a connection string or inherited PG settings. */
export const historyDatabase = Effect.fn("MigrationCompat.historyDatabase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Keep the pathname below the Unix-domain socket limit even on macOS.
  const socket = yield* fs.makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: "migration-history-",
  });
  const data = path.join(socket, "db");
  const bin = yield* Effect.try(() =>
    execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim(),
  );
  const run = (exe: string, args: string[]) =>
    Effect.try(() =>
      execFileSync(path.join(bin, exe), args, {
        env: { HOME: socket, LC_ALL: "C", PATH: bin },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  yield* run("initdb", ["-D", data, "-U", "postgres", "--auth=trust", "--no-sync", "--no-locale"]);
  yield* Effect.acquireRelease(
    run("pg_ctl", [
      "-D",
      data,
      "-l",
      path.join(socket, "log"),
      "-o",
      `-k ${socket} -c listen_addresses='' -p 5432`,
      "-w",
      "start",
    ]),
    () => run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]).pipe(Effect.orDie),
  );
  const sql = (statement: string) =>
    run("psql", [
      "-XAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      socket,
      "-p",
      "5432",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-c",
      statement,
    ]);
  return {
    socket,
    sql,
    url: `postgresql://postgres@localhost/postgres?host=${socket}&sslmode=disable`,
  };
});
