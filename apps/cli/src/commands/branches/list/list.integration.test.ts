import type { V1ListAllBranchesOutput, V1ListAllProjectsOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

import { mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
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
import { branchesListDelivery, type BranchesListFlags } from "./list.command.ts";

const branchesList = (flags: BranchesListFlags) =>
  CommandExecutor.use((executor) => executor.run(branchesListDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "list"])]),
  );

type Branches = typeof V1ListAllBranchesOutput.Type;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const PROJECT: (typeof V1ListAllProjectsOutput.Type)[number] = {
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

const SAMPLE_BRANCH: Branches[number] = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "feat-1",
  project_ref: "aaaaaaaaaaaaaaaaaaaa",
  parent_project_ref: "bbbbbbbbbbbbbbbbbbbb",
  region: "us-east-1",
  is_default: false,
  git_branch: "feat-1",
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: true,
};

const SAMPLE_BRANCH_PIPE: Branches[number] = {
  ...SAMPLE_BRANCH,
  name: "with|pipe",
  git_branch: "g|pipe",
};

const tempRoot = useTempWorkdir("supabase-branches-list-int-");

// Distinct refs per resolution source make it unambiguous which candidate a given call used.
const PARENT_REF = "parentprojectrefxxxx";
const BRANCH_OWN_REF = "branchownrefyyyyyyyy";
const EXPLICIT_REF = "explicitprojectrefzz";
const ENV_REF = "envprojectrefaaaaaaa";
const CACHE_REF = "cacheprojectrefbbbbb";
const FILE_ONLY_REF = "fileonlyprojectrefcc";
// A cached parent stands only while its branch list contains the linked branch.
const LINKED_BRANCH: Branches[number] = { ...SAMPLE_BRANCH, project_ref: BRANCH_OWN_REF };

function writeTempContent(workdir: string, name: string, content: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(workdir, "supabase", ".temp");
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, name), content);
  });
}

// Seeds `supabase/.temp/project-ref`, the 3rd-priority parent candidate.
function writeProjectRefFile(workdir: string, ref: string) {
  return writeTempContent(workdir, "project-ref", ref);
}

// Seeds `supabase/.temp/linked-project.json`, the 2nd-priority parent candidate, written only
// when `link` resolves a real project.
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
  readonly response?: Branches;
  readonly status?: number;
  readonly network?: "fail";
  readonly respond?: NonNullable<Parameters<typeof mockCommandPlatformApi>[0]>["handler"];
  readonly projectId?: Option.Option<string>;
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_BRANCH] },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: opts.projectId,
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
    response: { status: opts.status ?? 200, body: opts.response ?? [SAMPLE_BRANCH] },
    network: opts.network,
    handler: opts.respond,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    telemetry: telemetry.layer,
    linkedProjectCache: cache.layer,
    outputFlag: Option.fromUndefinedOr(opts.outputFlag),
  });
  return { layer, out, api, telemetry, cache };
}

describe("branches list integration", () => {
  it.effect("caches the resolved ref and flushes once when the fetch is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { layer, out, telemetry, cache } = setupTracked({
        format: "json",
        respond: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* branchesList({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.provide(layer),
        Effect.forkScoped,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(cache.cachedRef).toBe(VALID_REF);
      expect(cache.cacheCount).toBe(1);
      expect(telemetry.flushCount).toBe(1);
    }),
  );
  it.effect("renders a Glamour table with all 8 columns in text mode", () => {
    const { layer, out } = setup({ response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("ID");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("DEFAULT");
      expect(out.stdoutText).toContain("GIT BRANCH");
      expect(out.stdoutText).toContain("WITH DATA");
      expect(out.stdoutText).toContain("STATUS");
      expect(out.stdoutText).toContain("CREATED AT (UTC)");
      expect(out.stdoutText).toContain("UPDATED AT (UTC)");
      expect(out.stdoutText).toContain("feat-1");
      expect(out.stdoutText).toContain("2026-05-27 01:02:03");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders literal `|` characters in branch fields", () => {
    const { layer, out } = setup({ response: [SAMPLE_BRANCH_PIPE] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("with|pipe");
      expect(out.stdoutText).toContain("g|pipe");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders an empty table when API returns []", () => {
    const { layer, out } = setup({ response: [] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("STATUS");
      expect(out.stdoutText).not.toContain("feat-1");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event with { branches } for --output-format=json", () => {
    const { layer, out } = setup({ format: "json", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      const result: unknown = JSON.parse(out.stdoutText);
      expect(result).toBeDefined();
      expect(result).toMatchObject({ branches: [SAMPLE_BRANCH] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event for --output-format=stream-json", () => {
    const { layer, out } = setup({ format: "stream-json", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits byte-exact indented JSON for --output json", () => {
    const { layer, out } = setup({ outputFlag: "json", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText.startsWith("[\n  {\n")).toBe(true);
      expect(out.stdoutText.endsWith("]\n")).toBe(true);
      expect(out.stdoutText).toContain('"created_at": "2026-05-27T01:02:03Z"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits byte-exact YAML for --output yaml", () => {
    // Omits every optional field to assert how absent values render.
    const zeroBranch: Branches[number] = {
      id: "00000000-0000-0000-0000-000000000000",
      name: "Production",
      project_ref: "production-project-ref",
      parent_project_ref: "production-project-ref",
      region: "us-east-1",
      is_default: true,
      persistent: false,
      status: "FUNCTIONS_DEPLOYED",
      created_at: "0001-01-01T00:00:00Z",
      updated_at: "0001-01-01T00:00:00Z",
      with_data: false,
    };
    const { layer, out } = setup({ outputFlag: "yaml", response: [SAMPLE_BRANCH, zeroBranch] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toBe(`- createdat: 2026-05-27T01:02:03Z
  deletionscheduledat: null
  gitbranch: feat-1
  id: 11111111-2222-4333-8444-555555555555
  isdefault: false
  latestcheckrunid: null
  name: feat-1
  notifyurl: null
  parentprojectref: bbbbbbbbbbbbbbbbbbbb
  persistent: false
  prnumber: null
  previewprojectstatus: null
  projectref: aaaaaaaaaaaaaaaaaaaa
  region: us-east-1
  reviewrequestedat: null
  status: MIGRATIONS_PASSED
  updatedat: 2026-05-27T01:02:04Z
  withdata: true
- createdat: 0001-01-01T00:00:00Z
  deletionscheduledat: null
  gitbranch: null
  id: 00000000-0000-0000-0000-000000000000
  isdefault: true
  latestcheckrunid: null
  name: Production
  notifyurl: null
  parentprojectref: production-project-ref
  persistent: false
  prnumber: null
  previewprojectstatus: null
  projectref: production-project-ref
  region: us-east-1
  reviewrequestedat: null
  status: FUNCTIONS_DEPLOYED
  updatedat: 0001-01-01T00:00:00Z
  withdata: false
`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits nothing for --output toml when the branch list is empty", () => {
    const { layer, out } = setup({ outputFlag: "toml", response: [] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("wraps result as { branches = [...] } for --output toml", () => {
    const { layer, out } = setup({ outputFlag: "toml", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toBe(`[[branches]]
  CreatedAt = 2026-05-27T01:02:03Z
  GitBranch = "feat-1"
  Id = "11111111-2222-4333-8444-555555555555"
  IsDefault = false
  Name = "feat-1"
  ParentProjectRef = "bbbbbbbbbbbbbbbbbbbb"
  Persistent = false
  ProjectRef = "aaaaaaaaaaaaaaaaaaaa"
  Region = "us-east-1"
  Status = "MIGRATIONS_PASSED"
  UpdatedAt = 2026-05-27T01:02:04Z
  WithData = true
`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with BranchesEnvNotSupportedError for --output env", () => {
    const { layer } = setup({ outputFlag: "env", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        branchesList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("BranchesEnvNotSupportedError");
        expect(causeText).toContain("--output env flag is not supported");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty as identical to text mode (table render)", () => {
    const { layer, out } = setup({ outputFlag: "pretty", response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("STATUS");
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output flag wins over --output-format", () => {
    const { layer, out } = setup({
      format: "json",
      outputFlag: "yaml",
      response: [SAMPLE_BRANCH],
    });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("name: feat-1");
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes the resolved project ref to listAllBranches", () => {
    const { layer, api } = setup({ response: [SAMPLE_BRANCH] });
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.url).toContain(`/v1/projects/${VALID_REF}/branches`);
      assertPermissionDrift({ command: "branches list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "lists projects for the picker, then the branches, then fills the linked-project cache",
    () => {
      const out = mockOutput({ promptSelectResponses: [VALID_REF] });
      const api = mockCommandPlatformApi({
        handler: (request) => {
          if (request.url === "https://api.supabase.com/v1/projects") {
            return Effect.succeed(jsonResponse(request, 200, [PROJECT]));
          }
          if (request.url === `https://api.supabase.com/v1/projects/${VALID_REF}`) {
            return Effect.succeed(jsonResponse(request, 200, PROJECT));
          }
          return Effect.succeed(jsonResponse(request, 200, [SAMPLE_BRANCH]));
        },
      });
      const cliSettings = mockCommandSettings({
        workdir: tempRoot.current,
        projectId: Option.none(),
      });
      const layer = buildTestRuntime({
        out,
        api,
        cliSettings,
        tty: mockTty({ stdinIsTty: true }),
        linkedProjectCache: realLinkedProjectCache({
          httpClient: api.httpClientLayer,
          cliSettings,
        }),
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
        expect(yield* fs.exists(cachePath)).toBe(false);
        yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/v1/projects",
          `GET https://api.supabase.com/v1/projects/${VALID_REF}/branches`,
          `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
        ]);
        expect(out.stdoutText).toContain("feat-1");
        expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
          ref: VALID_REF,
        });
        assertPermissionDrift({ command: "branches list", requests: api.requests, exact: true });
      }).pipe(Effect.provide(layer));
    },
  );

  describe("parent-scoped resolution after linking a branch (CLI-2167 follow-up)", () => {
    it.effect(
      "resolves the linked PARENT (not the branch's own ref) when linked to a branch, and renders the table",
      () => {
        const { layer, out, api, workdir } = setup({
          projectId: Option.none(),
          response: [LINKED_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
          yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          expect(api.requests.map(({ url }) => url)).toEqual([
            `https://api.supabase.com/v1/projects/${PARENT_REF}/branches`,
            `https://api.supabase.com/v1/projects/${PARENT_REF}/branches`,
          ]);
          expect(out.stdoutText).toContain("STATUS");
          expect(out.stdoutText).toContain("feat-1");
          assertPermissionDrift({ command: "branches list", requests: api.requests, exact: true });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("announces the cached parent project as the production target", () => {
      const { layer, out, workdir } = setup({
        projectId: Option.none(),
        response: [LINKED_BRANCH],
      });
      return Effect.gen(function* () {
        yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
        yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
        yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toBe(
          `Target: project Parent Project (${PARENT_REF}) · production\n`,
        );
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "an explicit --remote=<ref> still wins over both the cache and the project-ref file",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.none(),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
          yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
          yield* branchesList({
            remote: Option.some({ _tag: "Ref", ref: EXPLICIT_REF }),
            projectRef: Option.none(),
          });
          expect(api.requests[0]?.url).toContain(`/v1/projects/${EXPLICIT_REF}/branches`);
          assertPermissionDrift({
            command: "branches list",
            activeFlags: { remote: EXPLICIT_REF },
            requests: api.requests,
            exact: true,
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a bare --remote resolves the linked parent from the project-ref file without the picker",
      () => {
        const api = mockCommandPlatformApi({
          response: { status: 200, body: [SAMPLE_BRANCH] },
        });
        const out = mockOutput({ promptSelectResponses: [VALID_REF] });
        const layer = buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current, projectId: Option.none() }),
          tty: mockTty({ stdinIsTty: true }),
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(tempRoot.current, FILE_ONLY_REF);
          yield* branchesList({
            remote: Option.some({ _tag: "Linked" }),
            projectRef: Option.none(),
          });
          expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            `GET https://api.supabase.com/v1/projects/${FILE_ONLY_REF}/branches`,
          ]);
          expect(out.promptSelectCalls).toHaveLength(0);
          assertPermissionDrift({
            command: "branches list",
            activeFlags: { remote: true },
            requests: api.requests,
            exact: true,
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a valid SUPABASE_PROJECT_ID wins over both the cache and the project-ref file",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.some(ENV_REF),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
          yield* writeLinkedProjectCacheFile(workdir, CACHE_REF);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          expect(api.requests[0]?.url).toContain(`/v1/projects/${ENV_REF}/branches`);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "SUPABASE_PROJECT_ID merely restating the linked branch ref is deduped; the cached parent wins (PR #6168 review)",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.some(BRANCH_OWN_REF),
          response: [LINKED_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, BRANCH_OWN_REF);
          yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          expect(api.requests.at(-1)?.url).toContain(`/v1/projects/${PARENT_REF}/branches`);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a garbage SUPABASE_PROJECT_ID hard-fails with InvalidProjectRefError even when a valid cache/file exists (PR #6168 review)",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.some("not-a-valid-ref"),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, FILE_ONLY_REF);
          yield* writeLinkedProjectCacheFile(workdir, CACHE_REF);
          const exit = yield* Effect.exit(
            branchesList({ remote: Option.none(), projectRef: Option.none() }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("InvalidProjectRefError");
          }
          expect(api.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a garbage SUPABASE_PROJECT_ID with no cache and no file falls back to the unchanged InvalidProjectRefError",
      () => {
        const { layer, api } = setup({ projectId: Option.some("not-a-valid-ref") });
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(
            branchesList({ remote: Option.none(), projectRef: Option.none() }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("InvalidProjectRefError");
          }
          expect(api.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("nothing linked anywhere, non-TTY, fails with the unchanged not-linked error", () => {
      const { layer, api } = setup({ projectId: Option.none() });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          branchesList({ remote: Option.none(), projectRef: Option.none() }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ProjectRefNotLinkedError");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "the cache alone is never proof of a link: no project-ref file/env means ProjectRefNotLinkedError, no API call (PR #6168 review)",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.none(),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            branchesList({ remote: Option.none(), projectRef: Option.none() }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("ProjectRefNotLinkedError");
          }
          expect(api.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a normal (non-branch) linked state via the project-ref file alone is unaffected",
      () => {
        const { layer, api, workdir } = setup({
          projectId: Option.none(),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, FILE_ONLY_REF);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          expect(api.requests[0]?.url).toContain(`/v1/projects/${FILE_ONLY_REF}/branches`);
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("active-branch marker in the pretty table (CLI-2167 follow-up)", () => {
    const OTHER_BRANCH: Branches[number] = {
      ...SAMPLE_BRANCH,
      id: "66666666-7777-4888-8999-999999999999",
      name: "other",
      project_ref: "zzzzzzzzzzzzzzzzzzzz",
    };

    it.effect("marks the linked branch's NAME cell with (active) and no other row", () => {
      const { layer, out, workdir, api } = setup({
        projectId: Option.none(),
        response: [SAMPLE_BRANCH, OTHER_BRANCH],
      });
      return Effect.gen(function* () {
        yield* writeProjectRefFile(workdir, SAMPLE_BRANCH.project_ref);
        yield* writeLinkedProjectCacheFile(workdir, PARENT_REF);
        yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
        expect(api.requests.at(-1)?.url).toContain(`/v1/projects/${PARENT_REF}/branches`);
        expect(out.stdoutText).toContain("feat-1 (active)");
        expect(out.stdoutText).not.toContain("other (active)");
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "omits the marker entirely for --output json (machine format, byte-identical to before)",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: "json",
          projectId: Option.none(),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, SAMPLE_BRANCH.project_ref);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          expect(out.stdoutText).not.toContain("active");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "omits the marker/field entirely for --output-format json (structured payload untouched)",
      () => {
        const { layer, out, workdir } = setup({
          format: "json",
          projectId: Option.none(),
          response: [SAMPLE_BRANCH],
        });
        return Effect.gen(function* () {
          yield* writeProjectRefFile(workdir, SAMPLE_BRANCH.project_ref);
          yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
          const result: unknown = JSON.parse(out.stdoutText);
          expect(result).toEqual({ branches: [SAMPLE_BRANCH], message: "" });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("renders no marker when the linked ref matches no listed branch", () => {
      const { layer, out } = setup({
        projectId: Option.some(EXPLICIT_REF),
        response: [SAMPLE_BRANCH],
      });
      return Effect.gen(function* () {
        yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stdoutText).not.toContain("(active)");
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect("fails with BranchesListUnexpectedStatusError on HTTP 503", () => {
    const { layer } = setup({ status: 503, response: [] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        branchesList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("BranchesListUnexpectedStatusError");
        expect(causeText).toContain("unexpected list branch status 503");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with BranchesListNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        branchesList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("BranchesListNetworkError");
        expect(causeText).toContain("failed to list branch");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes linked-project cache + telemetry state on success", () => {
    const { layer, telemetry, cache } = setupTracked();
    return Effect.gen(function* () {
      yield* branchesList({ remote: Option.none(), projectRef: Option.none() });
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes linked-project cache + telemetry state on failure", () => {
    const { layer, telemetry, cache } = setupTracked({ status: 503 });
    return Effect.gen(function* () {
      yield* Effect.exit(branchesList({ remote: Option.none(), projectRef: Option.none() }));
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});
