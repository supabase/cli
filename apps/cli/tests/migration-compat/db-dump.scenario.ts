import type { Scenario } from "./scenario.ts";

const dumpHeader = "-- synthetic café dump";
const dumpPrefix = `${dumpHeader}\r\n`;

// Stand in for Docker and its dump process, not for CLI output handling.
const docker = (partialFailure: boolean) => `#!/bin/sh
case "$1:$2" in
  image:inspect) [ "$#" -eq 3 ] && exit 0 ;;
  run:--rm)
    for arg do
      case "$arg" in
        *pg_dump*)
          printf '%s\\r\\n' '${dumpHeader}'
          ${
            partialFailure
              ? `printf '%s' 'CREATE TABLE synthetic ('
          printf '%s\\n' 'pg_dump: error: synthetic dump interrupted' >&2
          exit 42`
              : `printf '%s\\n' 'CREATE TABLE synthetic (id integer);'
          exit 0`
          }
          ;;
      esac
    done
    ;;
esac
printf '%s\\n' 'unexpected Docker fixture invocation' >&2
exit 125
`;

export const dbDump: Scenario = {
  name: "db-dump",
  argv: [
    "db",
    "dump",
    "--remote=postgresql://postgres:synthetic@127.0.0.1:6543/postgres?sslmode=disable",
    "--output-format",
    "<format>",
  ],
  cases: (["text", "json", "stream-json"] as const).flatMap((format) =>
    (["success", "partial-failure"] as const).map((outcome) => ({
      name: `${format}-${outcome}`,
      format,
      exitCode: outcome === "success" ? 0 : 1,
      routes: {},
      posixExecutables: { docker: docker(outcome === "partial-failure") },
      rawStdoutPrefix: dumpPrefix,
    })),
  ),
};
