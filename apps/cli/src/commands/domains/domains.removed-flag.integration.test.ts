import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import { AccessTokenRequiredError } from "../../auth/errors.ts";
import { commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { RemovedSurfaceError } from "../../command-internal/removed-command.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import {
  buildTestRuntime,
  isolatedHomeLayer,
  mockCommandPlatformApi,
  mockCommandSettings,
  useTempWorkdir,
} from "../../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockTelemetryRuntime,
} from "../../../tests/helpers/mocks.ts";
import { domainsCommand } from "./domains.command.ts";

const tempRoot = useTempWorkdir("supabase-domains-removed-flag-");

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([domainsCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

const PROJECT_REF = "abcdefghijklmnopqrst";

const SUBCOMMANDS = [
  ["create", "--custom-hostname", "example.com"],
  ["get"],
  ["reverify"],
  ["activate"],
  ["delete"],
] as const;

function runDomains(args: ReadonlyArray<string>, format: "text" | "json" = "text", token?: string) {
  const out = mockOutput({ format });
  const analytics = mockContextualAnalytics();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: mockCommandPlatformApi(),
      cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      analytics,
      runtimeInfo: isolatedHomeLayer(tempRoot.current, {
        SUPABASE_HOME: tempRoot.current,
        SUPABASE_ACCESS_TOKEN: token,
        SUPABASE_NO_KEYRING: "1",
      }),
    }),
    commandExecutorLayer,
    CliOutput.layer(textCliOutputFormatter()),
    mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
    Stdio.layerTest({ args: Effect.succeed(args) }),
  );
  return Command.runWith(testRoot, { version: "0.0.0-test" })(args).pipe(
    Effect.exit,
    Effect.provide(layer),
    Effect.map((exit) => ({ exit, out, analytics })),
  );
}

describe("domains command dispatch", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected network request"));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it.live("resolves the CNAME before initializing the hostname through the managed runtime", () =>
    Effect.gen(function* () {
      const hostname = "shop.example.com";
      const project = `https://api.supabase.com/v1/projects/${PROJECT_REF}`;
      const dns = `GET https://1.1.1.1/dns-query?name=${hostname}&type=5`;
      const initialize = `POST ${project}/custom-hostname/initialize`;
      const requests: string[] = [];
      let body: unknown;
      fetchSpy.mockImplementation(async (...[input, init]: Parameters<typeof fetch>) => {
        const request = input instanceof Request ? input : new Request(input.toString(), init);
        const route = `${request.method} ${request.url}`;
        requests.push(route);
        if (route === dns)
          return Response.json({ Answer: [{ type: 5, data: `${PROJECT_REF}.supabase.co.` }] });
        if (route === initialize) {
          body = await request.json();
          return Response.json(
            {
              status: "2_initiated",
              custom_hostname: hostname,
              data: { success: true, errors: [], messages: [], result: { id: "id-1", hostname } },
            },
            { status: 201 },
          );
        }
        if (route === `GET ${project}`)
          return Response.json({ id: PROJECT_REF, ref: PROJECT_REF, name: "Fixture" });
        throw new Error(`Unexpected request: ${route}`);
      });
      const { exit, out } = yield* runDomains(
        ["domains", "create", "--custom-hostname", hostname, `--remote=${PROJECT_REF}`, "--yes"],
        "json",
        `sbp_${"0".repeat(40)}`,
      );
      if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      expect(requests).toEqual([dns, initialize, `GET ${project}`]);
      expect(body).toEqual({ custom_hostname: hostname });
      expect(JSON.parse(out.stdoutText)).toMatchObject({
        status: "2_initiated",
        custom_hostname: hostname,
        message: "",
      });
    }),
  );

  it.live("needs credentials without the removed flag", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDomains(["domains", "get", "--project-ref", PROJECT_REF]);

      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      expect(Cause.squash(exit.cause)).toBeInstanceOf(AccessTokenRequiredError);
    }),
  );

  for (const [subcommand, ...subArgs] of SUBCOMMANDS) {
    for (const flag of ["--include-raw-output", "--include-raw-output=false"]) {
      it.live(`domains ${subcommand} rejects ${flag} with the removal error`, () =>
        Effect.gen(function* () {
          const { exit, analytics } = yield* runDomains([
            "domains",
            subcommand,
            ...subArgs,
            "--project-ref",
            PROJECT_REF,
            flag,
          ]);

          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) return;
          const error = Cause.squash(exit.cause);
          expect(error).toBeInstanceOf(RemovedSurfaceError);
          if (!(error instanceof RemovedSurfaceError)) return;
          expect(error.kind).toBe("flag");
          expect(error.message).toBe("--include-raw-output was removed.");
          expect(error.suggestion).toBe("Use -o json instead.");
          expect(fetchSpy).not.toHaveBeenCalled();

          const events = analytics.captured.filter((c) => c.event === "cli_command_executed");
          expect(events).toHaveLength(1);
          expect(events[0]?.properties).toMatchObject({
            command: `domains ${subcommand}`,
            exit_code: 1,
            error_fingerprint: "tag:RemovedSurfaceError:removed_flag",
          });
        }),
      );
    }
  }

  it.live("reports one JSON removal error and propagates the failure", () =>
    Effect.gen(function* () {
      const { exit, out } = yield* runDomains(
        ["domains", "get", "--project-ref", PROJECT_REF, "--include-raw-output"],
        "json",
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(Cause.squash(exit.cause)).toBeInstanceOf(RemovedSurfaceError);
      expect(out.failures).toMatchObject([
        {
          code: "RemovedSurfaceError",
          message: "--include-raw-output was removed.",
        },
      ]);
    }),
  );
});
