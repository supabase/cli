import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { runSupabaseEffect, withTempHome } from "../../../../tests/helpers/cli.ts";

import { startPgMock } from "../../../../../cli-e2e/src/server/pg-mock.ts";
import { renderGlamourTable } from "../../../output/glamour-table.ts";
import { dbStatsSpec } from "./db-stats/db-stats.query.ts";

import textBaseline from "./inspect-db.text-baseline.json";

const E2E_TIMEOUT_MS = 30_000;

// A definitely-closed local port: `--remote=<url>` resolves without a config.toml or running
// stack, then the native handler dials and fails fast — exercising the real subprocess path
// without depending on a live database in CI. The password is unique so a leak shows up even
// when the scheme or path of the URL is rewritten.
const DEAD_DB_PASSWORD = "e2e-dead-secret";
const DEAD_DB_URL = `postgres://postgres:${DEAD_DB_PASSWORD}@127.0.0.1:1/postgres`;

// `--agent no` forces text-mode output; otherwise the CLI may auto-select a machine format
// (JSON on stdout) in a detected coding-agent environment, routing the error away from stderr.
const TEXT_MODE = "--agent";
const TEXT_MODE_VALUE = "no";

describe("supabase inspect db", () => {
  for (const leaf of ["collation-drift", "cache-hit"] as const) {
    it.live(
      `preserves ${leaf} text output from ${textBaseline.revision}`,
      () =>
        withTempHome((home) =>
          Effect.scoped(
            Effect.gen(function* () {
              const pg = yield* Effect.acquireRelease(Effect.sync(startPgMock), (mock) =>
                Effect.sync(() => mock.stop()),
              );
              pg.setState(
                leaf === "cache-hit"
                  ? { type: "error", error: { code: "42501", message: "fixture query denied" } }
                  : {
                      type: "fixture",
                      fixture: {
                        columns: ["server_version_num"],
                        typeOids: [23],
                        rows: [["150000"]],
                      },
                    },
              );
              const result = yield* runSupabaseEffect(
                [
                  "inspect",
                  "db",
                  leaf,
                  "--agent=no",
                  `--remote=postgresql://postgres:fixture@127.0.0.1:${pg.port}/postgres?sslmode=disable`,
                ],
                { home: home.dir, env: { NO_COLOR: "1" } },
              );
              const expected = textBaseline.cases[leaf];
              expect(result.exitCode).toBe(expected.exitCode);
              expect(result.stdout).toBe(expected.stdout);
              expect(result.stderr).toBe(
                expected.stderr.replace("127.0.0.1:<port>", `127.0.0.1:${pg.port}`),
              );
            }),
          ),
        ),
      E2E_TIMEOUT_MS,
    );
  }
  it.live(
    "writes the complete empty db-stats table to stdout once",
    () =>
      withTempHome((home) =>
        Effect.scoped(
          Effect.gen(function* () {
            const pg = yield* Effect.acquireRelease(Effect.sync(startPgMock), (mock) =>
              Effect.sync(() => mock.stop()),
            );
            const { exitCode, stdout } = yield* runSupabaseEffect(
              [
                "inspect",
                "db",
                "db-stats",
                "--agent=no",
                `--remote=postgresql://postgres:fixture@127.0.0.1:${pg.port}/postgres?sslmode=disable`,
              ],
              { home: home.dir },
            );
            expect(exitCode).toBe(0);
            expect(stdout).toBe(renderGlamourTable(dbStatsSpec.headers, []));
          }),
        ),
      ),
    E2E_TIMEOUT_MS,
  );
  it.live(
    "inspect db locks fails gracefully when the database is unreachable",
    () =>
      withTempHome((home) =>
        Effect.gen(function* () {
          const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
            ["inspect", "db", "locks", TEXT_MODE, TEXT_MODE_VALUE, `--remote=${DEAD_DB_URL}`],
            { home: home.dir, env: { HOME: home.dir } },
          );
          expect(exitCode).toBe(1);
          expect(stderr).toContain("Target: custom Postgres (127.0.0.1:1)");
          expect(stderr).toMatch(/failed to connect to postgres|connection refused|ECONNREFUSED/i);
          expect(`${stdout}${stderr}`).not.toContain(DEAD_DB_PASSWORD);
          expect(`${stdout}${stderr}`).not.toContain(DEAD_DB_URL);
        }),
      ),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "inspect db cache-hit prints the deprecation notice before the connection error",
    () =>
      withTempHome((home) =>
        Effect.gen(function* () {
          const { exitCode, stderr } = yield* runSupabaseEffect(
            ["inspect", "db", "cache-hit", TEXT_MODE, TEXT_MODE_VALUE, `--remote=${DEAD_DB_URL}`],
            { home: home.dir, env: { HOME: home.dir } },
          );
          expect(exitCode).toBe(1);
          expect(stderr).toContain('Command "cache-hit" is deprecated, use "db-stats" instead.');
          const deprecationIndex = stderr.indexOf('Command "cache-hit" is deprecated');
          const bannerIndex = stderr.indexOf("Target: custom Postgres (127.0.0.1:1)");
          expect(deprecationIndex).toBeGreaterThanOrEqual(0);
          expect(bannerIndex).toBeGreaterThan(deprecationIndex);
        }),
      ),
    E2E_TIMEOUT_MS,
  );
});
