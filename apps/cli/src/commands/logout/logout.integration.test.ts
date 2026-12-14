import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer } from "effect";

import { mockOutput, mockStdin, mockTty } from "../../../tests/helpers/mocks.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import {
  useTempWorkdir,
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockCommandCredentialsTracked,
  mockTelemetryStateTracked,
  withConfigEnv,
} from "../../../tests/helpers/command-mocks.ts";
import { YesFlag } from "../../command-internal/global-flags.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { logoutExecution } from "./logout.command.ts";
import { CommandExecutor, commandExecutorLayer } from "../../command-internal/command-executor.ts";

const logout = () =>
  CommandExecutor.use((executor) =>
    executor.run({ owner: "executor", ...logoutExecution }, {}, Layer.empty),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["logout"])]));

const tempRoot = useTempWorkdir("supabase-logout-int-");

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly confirm?: boolean;
  readonly yes?: boolean;
  readonly deleteOutcome?: "ok" | "notLoggedIn" | "deleteError";
  readonly promptConfirmFail?: boolean;
  /** stdin interactivity; defaults to a TTY so prompt-driven tests reach the confirm. */
  readonly stdinIsTty?: boolean;
  /** Piped (non-TTY) stdin answers, one consumed per confirmation prompt. */
  readonly pipedAnswers?: ReadonlyArray<string>;
}

function setupLogout(opts: SetupOpts = {}) {
  const out = mockOutput({
    format: opts.format ?? "text",
    confirmLogout: opts.confirm ?? false,
    promptConfirmFail: opts.promptConfirmFail,
  });
  const telemetry = mockTelemetryStateTracked();
  const credentials = mockCommandCredentialsTracked({ deleteOutcome: opts.deleteOutcome ?? "ok" });
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: mockCommandPlatformApi({}),
      cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      commandPath: ["logout"],
      telemetry: telemetry.layer,
    }),
    credentials.layer,
    telemetry.layer,
    Layer.succeed(YesFlag, opts.yes ?? false),
    mockTty({ stdinIsTty: opts.stdinIsTty ?? true, stdoutIsTty: false }),
    mockStdin(
      opts.stdinIsTty ?? true,
      opts.pipedAnswers ? `${opts.pipedAnswers.join("\n")}\n` : undefined,
    ),
    Layer.succeed(CliArgs, { args: [] }),
  );
  return { layer, out, telemetry, credentials };
}

describe("logout integration", () => {
  it.effect("confirms then deletes the token + all project credentials", () => {
    const { layer, out, credentials } = setupLogout({ confirm: true });
    return Effect.gen(function* () {
      yield* logout();
      expect(credentials.deletedAll).toBe(true);
      expect(out.stdoutText).toContain(
        "Access token deleted successfully. You are now logged out.",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("--yes skips the prompt and logs out", () => {
    const { layer, out, credentials } = setupLogout({ yes: true });
    return Effect.gen(function* () {
      yield* logout();
      expect(credentials.deletedAll).toBe(true);
      expect(out.stderrText).toContain(
        "Do you want to log out? This will remove the access token from your system. [y/N] y\n",
      );
      expect(out.stdoutText).toContain(
        "Access token deleted successfully. You are now logged out.",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("declining the prompt cancels with a failure and does not sweep credentials", () => {
    const { layer, credentials } = setupLogout({ confirm: false });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(logout());
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LogoutCancelledError");
      }
      expect(credentials.deletedAll).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("empty non-interactive stdin takes the default (false) and cancels", () => {
    const { layer, credentials } = setupLogout({ stdinIsTty: false });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(logout());
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LogoutCancelledError");
      }
      expect(credentials.deletedAll).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors a piped 'y' on non-interactive stdin and logs out", () => {
    const { layer, credentials } = setupLogout({ stdinIsTty: false, pipedAnswers: ["y"] });
    return Effect.gen(function* () {
      yield* logout();
      expect(credentials.deletedAll).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors SUPABASE_YES and logs out even when a piped 'n' is present", () => {
    const { layer, credentials } = setupLogout({ stdinIsTty: false, pipedAnswers: ["n"] });
    return withConfigEnv(
      { SUPABASE_YES: "1" },
      Effect.gen(function* () {
        yield* logout();
        expect(credentials.deletedAll).toBe(true);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("not logged in: prints to stderr, exits 0, and does not sweep credentials", () => {
    const { layer, out, credentials } = setupLogout({
      yes: true,
      deleteOutcome: "notLoggedIn",
    });
    return Effect.gen(function* () {
      yield* logout();
      expect(out.stderrText).toContain("You were not logged in, nothing to do.");
      expect(out.stdoutText).not.toContain("Access token deleted successfully.");
      expect(credentials.deletedAll).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("delete failure propagates as a failure", () => {
    const { layer, credentials } = setupLogout({ yes: true, deleteOutcome: "deleteError" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(logout());
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("DeleteTokenError");
      }
      expect(credentials.deletedAll).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("resets the telemetry identity on successful logout", () => {
    const { layer, telemetry } = setupLogout({ confirm: true });
    return Effect.gen(function* () {
      yield* logout();
      expect(telemetry.identityReset).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("resets the telemetry identity even when not logged in", () => {
    const { layer, telemetry } = setupLogout({ confirm: true, deleteOutcome: "notLoggedIn" });
    return Effect.gen(function* () {
      yield* logout();
      expect(telemetry.identityReset).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry state on success", () => {
    const { layer, telemetry } = setupLogout({ yes: true });
    return Effect.gen(function* () {
      yield* logout();
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry state on cancel", () => {
    const { layer, telemetry } = setupLogout({ confirm: false });
    return Effect.gen(function* () {
      yield* Effect.exit(logout());
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  for (const format of ["json", "stream-json"] as const) {
    it.effect(
      `${format} emits one success result when the credential mock deletes the token`,
      () => {
        const { layer, out, credentials } = setupLogout({ format, yes: true, deleteOutcome: "ok" });
        return Effect.gen(function* () {
          yield* logout();
          const result = { message: "Access token deleted successfully. You are now logged out." };
          expect(credentials.deletedAll).toBe(true);
          if (format === "json") {
            expect(JSON.parse(out.stdoutText)).toEqual(result);
          } else {
            expect(out.events).toEqual([expect.objectContaining({ type: "result", data: result })]);
          }
        }).pipe(Effect.provide(layer));
      },
    );
  }

  for (const format of ["json", "stream-json"] as const) {
    it.effect(`${format} not-logged-in emits the not-logged-in message as the result`, () => {
      const { layer, out, credentials } = setupLogout({
        format,
        yes: true,
        deleteOutcome: "notLoggedIn",
      });
      return Effect.gen(function* () {
        yield* logout();
        const payload = format === "json" ? JSON.parse(out.stdoutText) : out.events[0]?.data;
        expect(payload).toEqual({ message: "You were not logged in, nothing to do." });
        expect(credentials.deletedAll).toBe(false);
      }).pipe(Effect.provide(layer));
    });
  }

  it.effect("json mode without --yes fails cleanly at the confirm prompt", () => {
    const { layer } = setupLogout({ format: "json", yes: false, promptConfirmFail: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(logout());
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("NonInteractiveError");
      }
    }).pipe(Effect.provide(layer));
  });
});
