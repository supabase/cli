import * as Platform from "../runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem, Path } from "effect";
import { makeTempHome, runSupabaseEffect, spawnSupabase } from "../../../tests/helpers/cli.ts";

/**
 * Only a genuine subprocess run proves the shipped binary's real OS exit code — the
 * classification logic itself is covered by `run.unit.test.ts` and `run.integration.test.ts`.
 */
describe("CLI process exit codes (CLI-1906)", () => {
  it.live("bare `branches` (no subcommand, no --help) exits 0", () =>
    Effect.gen(function* () {
      const { exitCode } = yield* runSupabaseEffect(["branches"]);
      expect(exitCode).toBe(0);
    }),
  );

  it.live("a genuine parse error still exits 1", () =>
    Effect.gen(function* () {
      const { exitCode } = yield* runSupabaseEffect(["branches", "--this-flag-does-not-exist"], {});
      expect(exitCode).toBe(1);
    }),
  );
});

/**
 * `withoutParseErrorHelpDump` (`run.ts`) is already covered against a real command definition,
 * in-process, by `run.integration.test.ts` — this is the one case that observes the real
 * subprocess boundary: whether stdout/stderr stay separated and the error text isn't duplicated.
 */
describe("CLI required-flag/choice parse errors (CLI-1901)", () => {
  it.live(
    "an unrecognized flag: stdout stays clean, the help/usage content and the single error line land on stderr with no duplicate",
    () =>
      Effect.gen(function* () {
        const { exitCode, stdout, stderr } = yield* runSupabaseEffect([
          "branches",
          "--this-flag-does-not-exist",
        ]);
        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("USAGE");
        const occurrences =
          stderr.split("Unrecognized flag: --this-flag-does-not-exist").length - 1;
        expect(occurrences).toBe(1);
        expect(
          stderr
            .trim()
            .endsWith("Try rerunning the command with --debug to troubleshoot the error."),
        ).toBe(true);
      }),
  );
});

/** Real-subprocess proof of the `afterSuccess` wiring; everything else lives in `upgrade-notice.unit.test.ts`. */
describe("CLI upgrade notice (#5853)", () => {
  const upgradeNoticeWorkdir = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-upgrade-notice-e2e-" });
    yield* fs.makeDirectory(path.join(workdir, "supabase", ".temp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(workdir, "supabase", "config.toml"),
      'project_id = "demo"\n',
    );
    yield* fs.writeFileString(path.join(workdir, "supabase", ".temp", "cli-latest"), "v99.99.99");
    return workdir;
  });

  it.live("prints the cached notice on success and honors SUPABASE_NO_UPDATE_NOTIFIER", () =>
    Effect.gen(function* () {
      const workdir = yield* upgradeNoticeWorkdir;

      const enabled = yield* runSupabaseEffect(["branches"], {
        cwd: workdir,
        env: { SUPABASE_NO_UPDATE_NOTIFIER: "0" },
      });
      expect(enabled.exitCode).toBe(0);
      expect(enabled.stderr).toContain("A new version of Supabase CLI is available: v99.99.99");

      const suppressed = yield* runSupabaseEffect(["branches"], { cwd: workdir });
      expect(suppressed.exitCode).toBe(0);
      expect(suppressed.stderr).not.toContain("A new version of Supabase CLI is available");

      // `--help` exits through the plain-success branch, bare `branches` through the
      // clean-ShowHelp one — both call sites must fire.
      const helped = yield* runSupabaseEffect(["branches", "--help"], {
        cwd: workdir,
        env: { SUPABASE_NO_UPDATE_NOTIFIER: "0" },
      });
      expect(helped.exitCode).toBe(0);
      expect(helped.stderr).toContain("A new version of Supabase CLI is available: v99.99.99");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.live("a failing command exits non-zero and prints no notice", () =>
    Effect.gen(function* () {
      const workdir = yield* upgradeNoticeWorkdir;

      const { exitCode, stderr } = yield* runSupabaseEffect(["branches", "--nope"], {
        cwd: workdir,
        env: { SUPABASE_NO_UPDATE_NOTIFIER: "0" },
      });
      expect(exitCode).toBe(1);
      expect(stderr).not.toContain("A new version of Supabase CLI is available");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.live("keeps the upgrade notice before a native command suggestion", () =>
    Effect.gen(function* () {
      const workdir = yield* upgradeNoticeWorkdir;

      const { exitCode, stderr } = yield* runSupabaseEffect(["gen", "signing-key"], {
        cwd: workdir,
        env: { SUPABASE_NO_UPDATE_NOTIFIER: "0" },
      });

      expect(exitCode).toBe(0);
      const noticeIndex = stderr.indexOf("A new version of Supabase CLI is available");
      const suggestionIndex = stderr.indexOf("To enable JWT signing keys in your local project:");
      expect(noticeIndex).toBeGreaterThanOrEqual(0);
      expect(suggestionIndex).toBeGreaterThan(noticeIndex);

      const suppressed = yield* runSupabaseEffect(["gen", "signing-key"], {
        cwd: workdir,
      });
      expect(suppressed.exitCode).toBe(0);
      expect(suppressed.stderr).not.toContain("A new version of Supabase CLI is available");
      expect(suppressed.stderr).toContain("To enable JWT signing keys in your local project:");
    }).pipe(Effect.provide(Platform.layer)),
  );
});

/* chmod 0o555 stops writes only for a non-root user, and not at all on Windows. */
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "CLI with an unwritable SUPABASE_HOME (CLI-3555)",
  () => {
    it.live("prints the version and one warning instead of crashing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-readonly-home-e2e-" });
        yield* Effect.acquireRelease(fs.chmod(parent, 0o555), () =>
          Effect.orDie(fs.chmod(parent, 0o755)),
        );
        const home = path.join(parent, "home");
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: () => new Response(null, { status: 204 }),
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );

        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(["--version"], {
          env: {
            SUPABASE_HOME: home,
            SUPABASE_TELEMETRY_DISABLED: undefined,
            DO_NOT_TRACK: undefined,
            SUPABASE_TELEMETRY_POSTHOG_KEY: "phc_readonly_home_e2e",
            SUPABASE_TELEMETRY_POSTHOG_HOST: server.url.origin,
          },
        });

        expect(exitCode).toBe(0);
        expect(stdout).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
        expect(stderr).toBe(
          `Warning: could not save telemetry state in ${home}; set SUPABASE_TELEMETRY_DISABLED=1 to opt out\n`,
        );
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    );
  },
);

/** Only a real pipe whose reader has exited reproduces the broken-pipe write. */
describe("CLI output to a closed pipe", () => {
  it.live.each(["text", "json"])("ends quietly with exit 0 in %s output", (format) =>
    Effect.gen(function* () {
      const { exitCode, stderr, timedOutAfterMs } = yield* runSupabaseEffect(
        ["gen", "signing-key", "--algorithm", "ES256", "--output-format", format],
        { closeStream: "stdout" },
      );
      expect(timedOutAfterMs).toBeUndefined();
      expect(exitCode).toBe(0);
      expect(stderr).not.toContain("Stdio");
      expect(stderr).not.toContain("StdoutClosedError");
    }),
  );

  it.live.each([
    { name: "a handler failure", args: ["projects", "list", "--output-format", "json"] },
    {
      name: "a parse failure",
      args: ["gen", "signing-key", "--algorithm", "BOGUS", "--output-format", "json"],
    },
  ])("keeps exit 1 for $name whose JSON error cannot be written", ({ args }) =>
    Effect.gen(function* () {
      const { exitCode, stderr, timedOutAfterMs } = yield* runSupabaseEffect(args, {
        closeStream: "stdout",
        env: { SUPABASE_ACCESS_TOKEN: undefined },
      });
      expect(timedOutAfterMs).toBeUndefined();
      expect(exitCode).toBe(1);
      expect(stderr).not.toContain("StdoutClosedError");
    }),
  );

  it.live("finishes with exit 0 once a direct `--debug` write met a closed stderr", () =>
    Effect.gen(function* () {
      const { exitCode, stdout, timedOutAfterMs } = yield* runSupabaseEffect(
        ["--debug", "gen", "signing-key", "--algorithm", "ES256"],
        { closeStream: "stderr" },
      );
      expect(timedOutAfterMs).toBeUndefined();
      expect(exitCode).toBe(0);
      expect(stdout).toContain('"alg":"ES256"');
    }),
  );
});

/** Terminal Ctrl-C reaches the shim's group and is forwarded again, so the binary sees repeats. */
describe("CLI interrupt", () => {
  it.live("exits 130 when Ctrl-C keeps arriving until the process ends", () =>
    Effect.gen(function* () {
      const home = yield* makeTempHome;
      const fs = yield* FileSystem.FileSystem;
      const requested = yield* Deferred.make<void>();
      const unanswered = Promise.withResolvers<Response>();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => {
              Deferred.doneUnsafe(requested, Effect.void);
              return unanswered.promise;
            },
          }),
        ),
        (running) => Effect.promise(() => running.stop(true)),
      );
      const profile = `${home.dir}/profile.yaml`;
      yield* fs.writeFileString(
        profile,
        `name: interrupt-e2e\napi_url: ${server.url.origin}\ndashboard_url: ${server.url.origin}\nproject_host: example.invalid\n`,
      );
      const child = yield* spawnSupabase(["projects", "list", "--output-format", "json"], {
        cwd: home.dir,
        home: home.dir,
        env: { SUPABASE_ACCESS_TOKEN: `sbp_${"a".repeat(40)}`, SUPABASE_PROFILE: profile },
      });
      const exited = yield* Effect.forkScoped(child.waitForExit());
      const exitedEarly = yield* Effect.raceFirst(
        Deferred.await(requested).pipe(Effect.as(undefined)),
        Fiber.join(exited),
      );
      expect(exitedEarly, "the CLI exited before calling the API").toBeUndefined();

      const interrupted = yield* Effect.raceFirst(
        Fiber.join(exited),
        Effect.forever(child.kill("SIGINT").pipe(Effect.andThen(Effect.yieldNow))),
      );

      expect(interrupted.exitFailure).toBeUndefined();
      expect(interrupted.exitCode).toBe(130);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});
