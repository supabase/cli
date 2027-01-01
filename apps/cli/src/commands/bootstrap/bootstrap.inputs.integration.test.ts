import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Redacted } from "effect";
import {
  COMPUTE_PROJECT_REF,
  setupCompute,
  type ComputeHttpRoutes,
} from "../../../tests/helpers/compute.ts";
import { mockOutput, mockTty } from "../../../tests/helpers/mocks.ts";
import { AgentFlag, OutputFlag } from "../../command-internal/global-flags.ts";
import { AiTool } from "../../shared/telemetry/ai-tool.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { collectHostedInputs, applyHostedInputs } from "./bootstrap.inputs.ts";

const secretRoute = `/v1/projects/${COMPUTE_PROJECT_REF}/secrets`;
const remoteSecret = (name: string) => ({ name, value: "remote-digest" });

function fixture(
  options: {
    readonly routes?: ComputeHttpRoutes;
    readonly interactive?: boolean;
    readonly format?: "text" | "json" | "stream-json";
    readonly outputFlag?: "json" | "yaml" | "toml";
    readonly agent?: "auto" | "yes" | "no";
    readonly aiTool?: string;
    readonly stdinIsTty?: boolean;
    readonly values?: ReadonlyArray<string>;
  } = {},
) {
  const compute = setupCompute({ workdir: "/tmp", routes: options.routes ?? {} });
  const out = mockOutput({
    interactive: options.interactive ?? true,
    format: options.format ?? "text",
  });
  const passwords: string[] = [];
  const beforePassword: string[] = [];
  const passwordOptions: Array<{ readonly preserveWhitespace?: boolean } | undefined> = [];
  const values = [...(options.values ?? [])];
  const output = Layer.effect(
    Output,
    Effect.gen(function* () {
      const base = yield* Output;
      return {
        ...base,
        promptPassword: (message: string, opts?: { readonly preserveWhitespace?: boolean }) =>
          Effect.sync(() => {
            beforePassword.push(out.stderrText);
            passwords.push(message);
            passwordOptions.push(opts);
            return values.shift() ?? "";
          }),
      };
    }),
  ).pipe(Layer.provide(out.layer));
  const layer = Layer.mergeAll(
    compute.http.layer,
    Layer.succeed(AgentFlag, options.agent ?? "auto"),
    Layer.succeed(AiTool, { name: Option.fromUndefinedOr(options.aiTool) }),
    Layer.succeed(OutputFlag, Option.fromUndefinedOr(options.outputFlag)),
    output,
    mockTty({ stdinIsTty: options.stdinIsTty ?? true }),
  );
  return { ...compute, out, passwords, passwordOptions, beforePassword, layer };
}

const collect = (
  secretsScope: string | ReadonlyArray<string> | undefined,
  projectRef: string | undefined = COMPUTE_PROJECT_REF,
) => collectHostedInputs({ projectRef, secretsScope });

describe("hosted template inputs", () => {
  it.effect("uses masked prompts only for absent custom names and delays all writes", () =>
    Effect.gen(function* () {
      const f = fixture({
        routes: { [`GET ${secretRoute}`]: { status: 200, body: [remoteSecret("EXISTING")] } },
        values: ["private-value"],
      });
      const pending = yield* collect(["EXISTING", "TOKEN", "TOKEN", "SUPABASE_URL"]).pipe(
        Effect.provide(f.layer),
      );
      expect(f.passwords).toEqual(["Value for TOKEN:"]);
      expect(f.beforePassword).toEqual([
        expect.stringContaining("Required hosted secrets: EXISTING, TOKEN."),
      ]);
      expect(f.passwordOptions).toEqual([{ preserveWhitespace: true }]);
      expect(f.out.promptTextCalls).toEqual([]);
      expect(pending.map(({ name }) => name)).toEqual(["TOKEN"]);
      expect(Redacted.value(pending[0]!.value)).toBe("private-value");
      expect(JSON.stringify(pending)).not.toContain("private-value");
      expect(f.http.routeKeys).toEqual([`GET ${secretRoute}`]);
      expect(f.out.stderrText).toContain("project-wide");
      expect(f.out.stderrText).toContain("other project services");
      expect(f.out.stderrText).not.toContain("private-value");
    }),
  );

  it.effect("reuses existing remote secrets without asking for values", () =>
    Effect.gen(function* () {
      const f = fixture({
        interactive: false,
        routes: { [`GET ${secretRoute}`]: { status: 200, body: [remoteSecret("TOKEN")] } },
      });
      const pending = yield* collect(["TOKEN"]).pipe(Effect.provide(f.layer));
      yield* applyHostedInputs(COMPUTE_PROJECT_REF, pending).pipe(Effect.provide(f.layer));
      expect(f.passwords).toEqual([]);
      expect(f.http.routeKeys).toEqual([`GET ${secretRoute}`]);
      expect(f.out.stderrText).toContain("Required hosted secrets: TOKEN.");
      expect(f.out.stderrText).not.toContain("remote-digest");
    }),
  );

  it.effect("does not infer required inputs from ordinary scopes or platform defaults", () =>
    Effect.gen(function* () {
      const f = fixture();
      for (const scope of [undefined, "all", "none", "supabase", [], ["SUPABASE_URL"]]) {
        expect(yield* collect(scope).pipe(Effect.provide(f.layer))).toEqual([]);
      }
      expect(f.http.requests).toEqual([]);
      expect(f.out.stderrText).not.toContain("Required hosted secrets");
    }),
  );

  for (const mode of [
    { interactive: false },
    { stdinIsTty: false },
    { format: "json" as const },
    { format: "stream-json" as const },
    { outputFlag: "json" as const },
    { outputFlag: "yaml" as const },
    { outputFlag: "toml" as const },
    { agent: "yes" as const },
    { aiTool: "codex" },
  ]) {
    it.effect(`names missing inputs without prompting in ${JSON.stringify(mode)}`, () =>
      Effect.gen(function* () {
        const f = fixture({
          ...mode,
          routes: { [`GET ${secretRoute}`]: { status: 200, body: [] } },
        });
        const result = yield* collect(["TOKEN", "OTHER"]).pipe(
          Effect.flip,
          Effect.provide(f.layer),
        );
        expect(result.message).toContain("TOKEN, OTHER");
        expect(result.message).toContain(
          `supabase secrets set --env-file <private-env-file> --remote=${COMPUTE_PROJECT_REF} --yes`,
        );
        expect(result.message).toContain(
          `retry bootstrap with --remote=${COMPUTE_PROJECT_REF} --yes`,
        );
        expect(result.message).toContain("reviewing the template");
        expect(f.passwords).toEqual([]);
        expect(f.http.requests.every(({ method }) => method === "GET")).toBe(true);
      }),
    );
  }

  it.effect("keeps explicit agent=no interactive text entry available", () =>
    Effect.gen(function* () {
      const f = fixture({ agent: "no", aiTool: "codex", values: ["private-value"] });
      const pending = yield* collectHostedInputs({
        projectRef: undefined,
        secretsScope: ["TOKEN"],
      }).pipe(Effect.provide(f.layer));
      expect(f.passwords).toEqual(["Value for TOKEN:"]);
      expect(pending.map(({ name }) => name)).toEqual(["TOKEN"]);
    }),
  );

  it.effect("collects for a new project without a remote read", () =>
    Effect.gen(function* () {
      const f = fixture({ values: ["private-value"] });
      const pending = yield* collectHostedInputs({
        secretsScope: ["TOKEN"],
        projectRef: undefined,
      }).pipe(Effect.provide(f.layer));
      expect(pending.map(({ name }) => name)).toEqual(["TOKEN"]);
      expect(f.http.requests).toEqual([]);
    }),
  );

  it.effect("rechecks names and preserves secrets added before consent", () =>
    Effect.gen(function* () {
      const f = fixture({
        routes: {
          [`GET ${secretRoute}`]: { status: 200, body: [remoteSecret("TOKEN")] },
          [`POST ${secretRoute}`]: { status: 201 },
        },
      });
      yield* applyHostedInputs(COMPUTE_PROJECT_REF, [
        { name: "TOKEN", value: Redacted.make("do-not-overwrite") },
        { name: "OTHER", value: Redacted.make("private-value") },
      ]).pipe(Effect.provide(f.layer));
      expect(f.http.routeKeys).toEqual([`GET ${secretRoute}`, `POST ${secretRoute}`]);
      expect(JSON.parse(f.http.requests[1]!.body)).toEqual([
        { name: "OTHER", value: "private-value" },
      ]);
    }),
  );

  it.effect("rejects empty or oversized inputs before any write", () =>
    Effect.gen(function* () {
      for (const value of ["", "x".repeat(24577)]) {
        const f = fixture({ values: ["first-value", value] });
        const result = yield* collectHostedInputs({
          secretsScope: ["FIRST", "SECOND"],
          projectRef: undefined,
        }).pipe(Effect.flip, Effect.provide(f.layer));
        expect(result.message).toContain("SECOND");
        expect(result.message).toContain("No secrets were saved");
        expect(f.http.requests).toEqual([]);
      }
    }),
  );

  it.effect("rejects unsafe names without reflecting config content", () =>
    Effect.gen(function* () {
      const f = fixture();
      const result = yield* collect(["private\nvalue"]).pipe(Effect.flip, Effect.provide(f.layer));
      expect(result.message).not.toContain("private");
      expect(f.passwords).toEqual([]);
      expect(f.http.requests).toEqual([]);
    }),
  );

  it.effect("does not expose server bodies when reading or writing secrets fails", () =>
    Effect.gen(function* () {
      for (const method of ["GET", "POST"]) {
        const f = fixture({
          routes: {
            [`GET ${secretRoute}`]: {
              status: method === "GET" ? 403 : 200,
              body: method === "GET" ? { message: "private-value" } : [],
            },
            [`POST ${secretRoute}`]: { status: 400, body: { message: "private-value" } },
          },
        });
        const result = yield* applyHostedInputs(COMPUTE_PROJECT_REF, [
          { name: "TOKEN", value: Redacted.make("private-value") },
        ]).pipe(Effect.flip, Effect.provide(f.layer));
        expect(JSON.stringify(result)).not.toContain("private-value");
        expect(result.message).toContain("secrets list");
        if (method === "POST") {
          expect(result.message).toContain("may have been applied");
          expect(result.message).toContain(
            `supabase secrets set --env-file <private-env-file> --remote=${COMPUTE_PROJECT_REF} --yes`,
          );
          expect(result.message).toContain(
            `retry bootstrap with --remote=${COMPUTE_PROJECT_REF} --yes`,
          );
        }
      }
    }),
  );
});
