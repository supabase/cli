import type { V1ListAllProjectsOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Path, Schema } from "effect";

import { mockAnalytics, mockOutput } from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { realLinkedProjectCache } from "../../../../tests/helpers/permission-real-layers.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { EventCommandExecuted } from "../../../shared/telemetry/event-catalog.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { projectsListDelivery } from "./list.command.ts";

const runList = CommandExecutor.use((executor) =>
  executor.run({ owner: "executor", ...projectsListDelivery }, {}, Layer.empty),
).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["projects", "list"])]));

type Projects = typeof V1ListAllProjectsOutput.Type;

const SAMPLE_PROJECT: Projects[number] = {
  id: VALID_REF,
  ref: VALID_REF,
  organization_id: "org-123",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  created_at: "2026-05-27T01:02:03Z",
  status: "ACTIVE_HEALTHY",
  database: {
    host: "db.alpha.supabase.co",
    version: "15.1",
    postgres_engine: "15",
    release_channel: "ga",
  },
};

const OTHER_PROJECT: Projects[number] = {
  ...SAMPLE_PROJECT,
  id: "qrstuvwxyzabcdefghij",
  ref: "qrstuvwxyzabcdefghij",
  name: "beta",
  region: "eu-west-1",
};

// Distinct fixture for the parent-fallback marker tests below.
const PARENT_PROJECT: Projects[number] = {
  ...SAMPLE_PROJECT,
  id: "parentprojectrefxxxx",
  ref: "parentprojectrefxxxx",
  name: "parent",
  region: "us-west-1",
};

const tempRoot = useTempWorkdir("supabase-projects-list-int-");
const API = "https://api.supabase.com";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const LinkedProjectsPayload = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ id: Schema.String, linked: Schema.Boolean })),
});

// Distinct 20-lowercase-letter refs used by the parent-fallback marker tests below.
const BRANCH_OWN_REF = "branchownrefyyyyyyyy";
const OTHER_CACHE_REF = "othercacherefzzzzzzz";

const writeTempContent = Effect.fnUntraced(function* (
  workdir: string,
  name: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = path.join(workdir, "supabase", ".temp");
  yield* fs.makeDirectory(tempDir, { recursive: true });
  yield* fs.writeFileString(path.join(tempDir, name), content);
});

function writeProjectRefFile(workdir: string, ref: string) {
  return writeTempContent(workdir, "project-ref", ref);
}

function writeLinkedProjectCacheFile(workdir: string, ref: string) {
  return writeTempContent(
    workdir,
    "linked-project.json",
    `{"ref":"${ref}","name":"Parent Project","organization_id":"org_1","organization_slug":"acme"}`,
  );
}

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  readonly response?: unknown;
  readonly status?: number;
  readonly network?: "fail";
  // When `false`, the linked project ref is unset so no bullet renders.
  readonly linked?: boolean;
  // Explicit override — takes precedence over `linked` when provided, for tests that seed a
  // project ref other than the `linked: true` default.
  readonly projectId?: Option.Option<string>;
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_PROJECT] },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: opts.projectId ?? (opts.linked === false ? Option.none() : Option.some(VALID_REF)),
  });
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });
  return { layer, out, api, workdir: tempRoot.current };
}

function setupTracked(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_PROJECT] },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: opts.projectId ?? (opts.linked === false ? Option.none() : Option.some(VALID_REF)),
  });
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();
  const analytics = mockAnalytics();
  const cacheCallsAtFlush: number[] = [];
  const telemetryWithOrderCheck = Layer.effect(
    TelemetryState,
    Effect.map(TelemetryState, (state) => ({
      ...state,
      flush: Effect.sync(() => cacheCallsAtFlush.push(cache.cacheCount)).pipe(
        Effect.andThen(state.flush),
      ),
    })),
  ).pipe(Layer.provide(telemetry.layer));
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    analytics,
    telemetry: telemetryWithOrderCheck,
    linkedProjectCache: cache.layer,
  });
  return { layer, out, telemetry, cache, analytics, cacheCallsAtFlush };
}

describe("projects list integration", () => {
  it.effect("renders a Glamour table with all six columns in text mode", () => {
    const { layer, out, api } = setup({ response: [SAMPLE_PROJECT, OTHER_PROJECT] });
    return Effect.gen(function* () {
      yield* runList;
      assertPermissionDrift({ command: "projects list", requests: api.requests, exact: true });
      expect(out.stdoutText).toContain("LINKED");
      expect(out.stdoutText).toContain("ORG ID");
      expect(out.stdoutText).toContain("REFERENCE ID");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("REGION");
      expect(out.stdoutText).toContain("CREATED AT (UTC)");
      expect(out.stdoutText).toContain("East US (North Virginia)");
      expect(out.stdoutText).toContain("2026-05-27 01:02:03");
      expect(out.stdoutText).toContain("alpha");
    }).pipe(Effect.provide(layer));
  });

  it.effect("marks the linked project with a bullet", () => {
    const { layer, out } = setup({ response: [SAMPLE_PROJECT], linked: true });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).toContain("●");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders no bullet when nothing is linked", () => {
    const { layer, out } = setup({ response: [SAMPLE_PROJECT], linked: false });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).not.toContain("●");
    }).pipe(Effect.provide(layer));
  });

  it.effect("warns on stderr when no project is linked", () => {
    const { layer, out } = setup({ response: [SAMPLE_PROJECT], linked: false });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stderrText).toContain("Cannot find project ref. Have you run supabase link?");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not warn on stderr when a project is linked", () => {
    const { layer, out } = setup({ response: [SAMPLE_PROJECT], linked: true });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stderrText).not.toContain("Cannot find project ref");
    }).pipe(Effect.provide(layer));
  });

  describe("parent-fallback marker after linking a branch (CLI-2167 follow-up)", () => {
    it.effect(
      "marks the parent's row (via linked-project.json) when the linked ref is a branch not in the list, asserting both the bullet and json linked:true",
      () => {
        const { layer, out, workdir } = setup({
          projectId: Option.none(),
          response: [SAMPLE_PROJECT, PARENT_PROJECT],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
          yield* writeLinkedProjectCacheFile(workdir, PARENT_PROJECT.id);
          yield* runList;
          expect(out.stdoutText).toContain("●");
          expect(out.stdoutText).toContain("parent");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("marks the parent in the JSON payload but caches the linked branch ref", () => {
      const { layer, out, cache } = setupTracked({
        format: "json",
        projectId: Option.none(),
        response: [SAMPLE_PROJECT, PARENT_PROJECT],
      });
      return Effect.gen(function* () {
        yield* writeProjectRefFile(tempRoot.current, BRANCH_OWN_REF);
        yield* writeLinkedProjectCacheFile(tempRoot.current, PARENT_PROJECT.id);
        yield* runList;
        expect(cache.cachedRef).toBe(BRANCH_OWN_REF);
        const result: unknown = JSON.parse(out.stdoutText);
        const { projects } = yield* Schema.decodeUnknownEffect(LinkedProjectsPayload)(result);
        expect(projects.find((p) => p.id === PARENT_PROJECT.id)?.linked).toBe(true);
        expect(projects.find((p) => p.id === SAMPLE_PROJECT.id)?.linked).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "an exact match wins outright — a cache pointing at a different project must not steal the marker",
      () => {
        const { layer, out, workdir } = setup({
          projectId: Option.none(),
          response: [SAMPLE_PROJECT, PARENT_PROJECT],
        });
        return Effect.gen(function* () {
          // Cache points elsewhere; the exact match on SAMPLE_PROJECT must still win outright.
          yield* writeProjectRefFile(workdir, SAMPLE_PROJECT.id);
          yield* writeLinkedProjectCacheFile(workdir, OTHER_CACHE_REF);
          yield* runList;
          expect(out.stdoutText).toContain("●");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "no marker when the linked ref matches no row and the parent chain yields nothing usable",
      () => {
        const { layer, out } = setup({
          // `resolveOptional` returns this unvalidated ref as Some (matching no row); the
          // parent chain's only candidate is the same invalid value, so the fallback also
          // yields nothing.
          projectId: Option.some("not-a-valid-ref"),
          response: [SAMPLE_PROJECT, PARENT_PROJECT],
        });
        return Effect.gen(function* () {
          yield* runList;
          expect(out.stdoutText).not.toContain("●");
        }).pipe(Effect.provide(layer));
      },
    );
  });

  it.effect("emits a success event with { projects } for --output-format json", () => {
    const { layer, out } = setup({ format: "json", response: [SAMPLE_PROJECT], linked: true });
    return Effect.gen(function* () {
      yield* runList;
      const result: unknown = JSON.parse(out.stdoutText);
      expect(result).toBeDefined();
      expect(result).toMatchObject({ projects: [{ linked: true }] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event for --output-format stream-json", () => {
    const { layer, out } = setup({ format: "stream-json", response: [SAMPLE_PROJECT] });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty as identical to text mode (table render)", () => {
    const { layer, out } = setup({ outputFlag: "pretty", response: [SAMPLE_PROJECT] });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).toContain("REFERENCE ID");
      expect(out.stdoutText).toContain("alpha");
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits indented --output json with `linked: true` and a trailing newline", () => {
    const { layer, out } = setup({ outputFlag: "json", response: [SAMPLE_PROJECT], linked: true });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText.startsWith("[\n  {\n")).toBe(true);
      expect(out.stdoutText.endsWith("]\n")).toBe(true);
      expect(out.stdoutText).toContain('"linked": true');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a YAML array for --output yaml", () => {
    const { layer, out } = setup({ outputFlag: "yaml", response: [SAMPLE_PROJECT] });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).toContain("name: alpha");
      expect(out.stdoutText).toContain("linked:");
    }).pipe(Effect.provide(layer));
  });

  it.effect("wraps the result as { projects = [...] } for --output toml", () => {
    const { layer, out } = setup({ outputFlag: "toml", response: [SAMPLE_PROJECT] });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).toContain("[[projects]]");
      expect(out.stdoutText).toContain('  Name = "alpha"');
      expect(out.stdoutText).toContain("  Linked = true");
      expect(out.stdoutText).toContain("  [projects.Database]");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with ProjectsEnvNotSupportedError for --output env", () => {
    const { layer } = setup({ outputFlag: "env", response: [SAMPLE_PROJECT] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runList);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("ProjectsEnvNotSupportedError");
        expect(causeText).toContain("--output env flag is not supported");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with ProjectsListNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runList);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("ProjectsListNetworkError");
        expect(causeText).toContain("failed to list projects");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with ProjectsListUnexpectedStatusError on HTTP 500", () => {
    const { layer } = setup({ status: 500, response: [] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runList);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ProjectsListUnexpectedStatusError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with an unexpected-status error when the body is not an array", () => {
    const { layer } = setup({ response: {} });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runList);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ProjectsListUnexpectedStatusError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes through project fields the schema does not declare", () => {
    const { layer, out } = setup({
      outputFlag: "json",
      response: [{ ...SAMPLE_PROJECT, undeclared_field: "kept" }],
    });
    return Effect.gen(function* () {
      yield* runList;
      expect(out.stdoutText).toContain('"undeclared_field": "kept"');
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { linked: true, status: 200 },
    { linked: false, status: 200 },
    { linked: true, status: 500 },
    { linked: false, status: 500 },
  ])(
    "flushes once after optional cache work (linked=$linked, status=$status)",
    ({ linked, status }) => {
      const { layer, out, telemetry, cache, analytics, cacheCallsAtFlush } = setupTracked({
        linked,
        status,
        format: "json",
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(runList);
        expect(Exit.isSuccess(exit)).toBe(status === 200);
        expect(cache.cacheCount).toBe(linked ? 1 : 0);
        expect(cache.cachedRef).toBe(linked ? VALID_REF : undefined);
        expect(telemetry.flushCount).toBe(1);
        expect(cacheCallsAtFlush).toEqual([linked ? 1 : 0]);
        const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
        expect(events.map(({ properties }) => properties.exit_code)).toEqual([
          status === 200 ? 0 : 1,
        ]);
        if (status === 500) {
          expect(events[0]?.properties.error_fingerprint).toMatch(
            /^tag:ProjectsListUnexpectedStatusError/u,
          );
          expect(out.failures).toHaveLength(1);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fills the real linked-project cache for a ref saved in supabase/.temp", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.sync(() => {
          if (request.method === "GET" && request.url === `${API}/v1/projects`) {
            return jsonResponse(request, 200, [SAMPLE_PROJECT]);
          }
          if (request.method === "GET" && request.url === `${API}/v1/projects/${VALID_REF}`) {
            return jsonResponse(request, 200, SAMPLE_PROJECT);
          }
          return jsonResponse(request, 404, { message: "unexpected request" });
        }),
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
    });
    const layer = buildTestRuntime({
      out,
      api,
      cliSettings,
      linkedProjectCache: realLinkedProjectCache({ httpClient: api.httpClientLayer, cliSettings }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* writeProjectRefFile(tempRoot.current, VALID_REF);
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);

      yield* runList;

      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${API}/v1/projects`,
        `GET ${API}/v1/projects/${VALID_REF}`,
      ]);
      expect(out.stdoutText).toContain("●");
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "projects list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });
});
