import { BunServices } from "@effect/platform-bun";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Option, FileSystem, Path, Schema } from "effect";
import {
  makeComputeProject,
  setupCompute,
  computeResource,
  computeRoute,
  COMPUTE_PROJECT_REF,
} from "../../../../../tests/helpers/compute.ts";
import { describeComputeTargetSelection } from "../../../../../tests/helpers/compute-target-selection.ts";
import { assertPermissionDrift } from "../../../../../tests/helpers/permission-drift.ts";
import { projectResponse } from "../../../../../tests/helpers/permission-real-layers.ts";
import { resolveWorkdir } from "../../../../config/command-settings.layer.ts";
import { ProjectRefNotLinkedError } from "../../../../config/project-ref.errors.ts";
import { ComputeEnvNotSupportedError } from "../../../../shared/compute/compute-command.errors.ts";
import {
  ComputeApiUnexpectedStatusError,
  ComputeProjectNotFoundError,
  ComputeRouteNotFoundError,
  ComputeUnavailableError,
} from "../../../../shared/compute/compute.errors.ts";
import { computeList } from "./list.handler.ts";

const CONFIG = `project_id = "demo"

[compute.api]
runtime = "node"
size = "2gb"

[compute.old]
runtime = "deno"
`;

function project(config = CONFIG) {
  return makeComputeProject({ "supabase/config.toml": config });
}

const listRoute = `GET ${computeRoute()}`;

describe("compute list", () => {
  it.effect("shows configured and deployed compute as one inventory", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 200,
            body: {
              data: [
                computeResource({ name: "api", runtime: "node", imageVersion: "v3" }),
                computeResource({
                  name: "box",
                  runtime: "sandbox",
                  exposure: "private",
                  instances: 2,
                }),
              ],
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        const stdout = out.stdoutText;
        expect(stdout).toContain("NAME");

        const rows = stdout
          .split("\n")
          .filter((line) => /\|/.test(line) && /api|box|old/.test(line));
        expect(rows).toHaveLength(3);
        // Sorted by name, so `api`, `box`, then the scaffolded-but-undeployed `old`.
        expect(rows[0]).toContain("2gb (1 vCPU)");
        // The URL is deliberately not a column: one derivable field pushed the
        // table past 130 columns. The machine payload still carries it.
        expect(stdout).not.toContain("https://");
        expect(rows[1]).toContain("sandbox");
        expect(rows[2]).toContain("not deployed");
        expect(http.routeKeys).toEqual([listRoute]);
        assertPermissionDrift({
          command: "compute list",
          variant: { computeEnabled: true },
          requests: http.driftRequests,
          exact: true,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("picks the project, lists its compute and records the linked project", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupCompute({
        workdir: repo.dir,
        realLayers: true,
        interactive: true,
        promptSelectResponses: [COMPUTE_PROJECT_REF],
        routes: {
          "GET /v1/projects": { status: 200, body: [projectResponse(COMPUTE_PROJECT_REF)] },
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}`]: {
            status: 200,
            body: projectResponse(COMPUTE_PROJECT_REF),
          },
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "api", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(http.routeKeys).toEqual([
          "GET /v1/projects",
          listRoute,
          `GET /v1/projects/${COMPUTE_PROJECT_REF}`,
        ]);
        expect(out.promptSelectCalls).toHaveLength(1);
        expect(out.stdoutText).toContain("api");
        expect(yield* fs.exists(`${repo.dir}/supabase/.temp/linked-project.json`)).toBe(true);
        assertPermissionDrift({
          command: "compute list",
          variant: { computeEnabled: true },
          requests: http.driftRequests,
          exact: true,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("does not assert a runtime for a compute that has never been deployed", () =>
    Effect.gen(function* () {
      const repo = yield* project(`project_id = "demo"\n\n[compute.ghost]\n`);
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: { [listRoute]: { status: 200, body: { data: [] } } },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        const row = out.stdoutText.split("\n").find((line) => line.includes("ghost"));
        expect(row).toBeDefined();
        expect(row).not.toContain("dockerfile");
        expect(row).toContain("not deployed");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A local directory with no `[compute.<name>]` entry: pushable, and the
  // runtime is the only thing a push would have to work out for itself.
  it.effect("calls out a deployed compute that config.toml does not know about", () =>
    Effect.gen(function* () {
      const created = yield* makeComputeProject({
        "supabase/config.toml": `project_id = "demo"\n`,
        "supabase/compute/stray/index.js": "export default {};\n",
      });
      const repo = {
        dir: created.dir,
      };
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "stray", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stderrText).toContain("stray");
        expect(out.stderrText).toContain("guess the runtime");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Two of them, so the advisory has to read as a list rather than as one name
  // with a stray verb.
  it.effect("calls out every deployed compute config.toml does not know about", () =>
    Effect.gen(function* () {
      const created = yield* makeComputeProject({
        "supabase/config.toml": `project_id = "demo"\n`,
        "supabase/compute/stray/index.js": "export default {};\n",
        "supabase/compute/spare/index.js": "export default {};\n",
      });
      const repo = {
        dir: created.dir,
      };
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 200,
            body: {
              data: [
                computeResource({ name: "stray", runtime: "node" }),
                computeResource({ name: "spare", runtime: "node" }),
              ],
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stderrText).toContain("spare, stray are deployed but not in");
        expect(out.stderrText).toContain("guess the runtime");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Deletion is asynchronous, so a compute can be listed while it is being torn
  // down. Reporting its build state would show `active` for something on its
  // way out.
  it.effect("shows a compute being torn down as deleting", () =>
    Effect.gen(function* () {
      const repo = yield* project(`project_id = "demo"\n\n[compute.api]\nruntime = "node"\n`);
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "api", runtime: "node", deleting: true })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stdoutText).toContain("deleting");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Nothing local at all: `deployOneCompute` checks the source directory before
  // it ever infers a runtime, so "would have to guess the runtime" named the
  // wrong prerequisite for this one.
  it.effect("tells a compute with no local source to restore it, not to expect a guess", () =>
    Effect.gen(function* () {
      const repo = yield* project(`project_id = "demo"\n`);
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "stray", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stderrText).toContain("no source in this project");
        expect(out.stderrText).not.toContain("guess the runtime");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("says so when the project has no compute at all", () =>
    Effect.gen(function* () {
      const repo = yield* project(`project_id = "demo"\n`);
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: { [listRoute]: { status: 200, body: { data: [] } } },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stdoutText).toContain(
          "No compute found. Scaffold one with supabase compute new <name>.",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("emits the inventory as structured data in json mode", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        format: "json",
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "api", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        const success = out.messages.findLast(
          (message) => message.type === "success" && message.data !== undefined,
        );
        expect(success?.data).toMatchObject({ project_ref: COMPUTE_PROJECT_REF });
        expect(success?.data?.["compute"]).toEqual([
          {
            name: "api",
            configured: true,
            local: true,
            deployed: true,
            runtime: "node",
            size: "2gb-1vcpu",
            state: "active",
            instances: 1,
            url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/api`,
          },
          {
            name: "old",
            configured: true,
            local: true,
            deployed: false,
            runtime: "deno",
            size: undefined,
            state: "not deployed",
            instances: undefined,
            url: undefined,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("serialises the inventory for the -o flag", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        outputFlag: "json",
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "api", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        // `-o` payloads own stdout outright: no clack success line may share it.
        const parsed = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ project_ref: Schema.String, compute: Schema.Array(Schema.Unknown) }),
          ),
        )(out.stdoutText);
        expect(parsed.project_ref).toBe(COMPUTE_PROJECT_REF);
        expect(parsed.compute).toHaveLength(2);
        expect(out.messages.filter((m) => m.type === "success")).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses -o env before making any request at all", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupCompute({
        workdir: repo.dir,
        outputFlag: "env",
        routes: { [listRoute]: { status: 200, body: { data: [] } } },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeEnvNotSupportedError);
        expect(http.routeKeys).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Until the Management API ships `not_found.compute.not_enabled`, an unenrolled
  // project answers the shared `generic_not_found`, which no branch claims — so
  // this pins the fallback that carries the alpha refusal until then.
  it.effect("still reports the alpha refusal's pre-rollout body as unavailable", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 404,
            body: {
              error: {
                code: "generic_not_found",
                message: "Compute is not available for this project",
              },
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeUnavailableError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reports the alpha refusal's own code as unavailable, not as a missing project", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 404,
            body: {
              error: {
                code: "not_found.compute.not_enabled",
                message: "Compute is not available for this project",
              },
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeUnavailableError);
        expect(error).not.toBeInstanceOf(ComputeProjectNotFoundError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("names the unserved route instead of the project when the API has no such route", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 404,
            body: {
              error: {
                code: "not_found",
                message: `Cannot GET /v2/projects/${COMPUTE_PROJECT_REF}/compute`,
              },
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        assert.instanceOf(error, ComputeRouteNotFoundError);
        expect(error).not.toBeInstanceOf(ComputeProjectNotFoundError);
        expect(error.detail).toContain(`GET /v2/projects/${COMPUTE_PROJECT_REF}/compute`);
        expect(error.suggestion).toContain("supabase issue");
        expect(error.suggestion).not.toContain("supabase link");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("still reports a missing project when the 404 is the project's own", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [listRoute]: {
            status: 404,
            body: { error: { code: "not_found", message: "Not Found" } },
          },
        },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeProjectNotFoundError);
        expect(error).toMatchObject({ suggestion: expect.stringContaining("supabase link") });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("surfaces an unexpected status rather than showing an empty list", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupCompute({
        workdir: repo.dir,
        routes: { [listRoute]: { status: 500, body: { message: "boom" } } },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeApiUnexpectedStatusError);
        expect(http.routeKeys).toEqual([listRoute]);
        assertPermissionDrift({
          command: "compute list",
          variant: { computeEnabled: true },
          requests: http.driftRequests,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("uses an explicit --remote=<ref> without a linked project", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupCompute({
        workdir: repo.dir,
        linked: false,
        routes: {
          "GET /v2/projects/qrstuvwxyzabcdefghij/compute": { status: 200, body: { data: [] } },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({
          remote: Option.some({ _tag: "Ref", ref: "qrstuvwxyzabcdefghij" }),
          projectRef: Option.none(),
        });

        expect(http.routeKeys).toEqual(["GET /v2/projects/qrstuvwxyzabcdefghij/compute"]);
        assertPermissionDrift({
          command: "compute list",
          variant: { computeEnabled: true },
          activeFlags: { remote: "qrstuvwxyzabcdefghij" },
          requests: http.driftRequests,
          exact: true,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("requires a linked project when no ref is given", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir, linked: false });

      return yield* Effect.gen(function* () {
        const error = yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ProjectRefNotLinkedError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A directory under the compute root with no `[compute.<name>]` entry is what
  // a bare `push` discovers and deploys, so an inventory that leaves it out can
  // say "No compute found" about a compute `push` would happily deploy.
  it.effect("includes a local compute directory that has no config entry", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project('project_id = "demo"\n');
      yield* fs.makeDirectory(path.join(repo.dir, "supabase", "compute", "scaffolded"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(repo.dir, "supabase", "compute", "scaffolded", "index.js"),
        "export {};\n",
      );
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: { [listRoute]: { status: 200, body: { data: [] } } },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stdoutText).toContain("scaffolded");
        expect(out.stdoutText).not.toContain("No compute found");
        // Never deployed, so it is not announced as a deployed-but-unconfigured
        // orphan either.
        expect(out.stderrText).not.toContain("scaffolded");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The API omits `spec.runtime` only for a context-only build, so for a
  // deployed compute its absence *is* dockerfile. Falling back to the local
  // config there made `-o json` report a runtime the text table contradicted.
  it.effect("reports a deployed dockerfile compute as dockerfile in both renderings", () =>
    Effect.gen(function* () {
      const repo = yield* project('project_id = "demo"\n\n[compute.api]\nruntime = "node"\n');
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        format: "json",
        routes: {
          [listRoute]: { status: 200, body: { data: [computeResource({ name: "api" })] } },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        const success = out.messages.findLast(
          (message) => message.type === "success" && message.data !== undefined,
        );
        expect(success?.data?.["compute"]).toMatchObject([{ name: "api", runtime: "dockerfile" }]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // An undeployed compute has no `size`/`instances` and a private one no `url`,
  // so a realistic inventory hands the encoder a payload full of holes. Pins
  // that they are omitted rather than rendered or thrown on.
  it.effect("encodes TOML for an inventory holding undeployed and private compute", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        outputFlag: "toml",
        routes: {
          [listRoute]: {
            status: 200,
            body: {
              data: [computeResource({ name: "api", runtime: "node", exposure: "private" })],
            },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stdoutText).toContain("project_ref = ");
        expect(out.stdoutText).not.toContain("undefined");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("encodes YAML when -o yaml asks for it", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        outputFlag: "yaml",
        routes: {
          [listRoute]: {
            status: 200,
            body: { data: [computeResource({ name: "api", runtime: "node" })] },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() });

        expect(out.stdoutText).toContain("project_ref:");
        expect(out.stdoutText).toContain("name: api");
        // The table would have gone to stdout too, and broken the document.
        expect(out.stdoutText).not.toContain("NAME");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `table`/`csv` are accepted by the global flag for `db query`'s benefit; every
  // other resource command, including this one, renders text for them too.
  it.effect.each(["pretty", "table", "csv"] as const)(
    "renders text rather than TOML for -o %s",
    (outputFlag) =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupCompute({
          workdir: repo.dir,
          outputFlag,
          routes: {
            [listRoute]: {
              status: 200,
              body: { data: [computeResource({ name: "api", runtime: "node" })] },
            },
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeList({ remote: Option.none(), projectRef: Option.none() });

          expect(out.stdoutText).toContain("NAME");
          expect(out.stdoutText).not.toContain("project_ref = ");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("flushes telemetry when the project config cannot be loaded", () =>
    Effect.gen(function* () {
      const repo = yield* project("project_id = [unclosed\n");
      const { layer, telemetry } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeList({ remote: Option.none(), projectRef: Option.none() }).pipe(Effect.flip);

        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "discovers a config.json-only project's [compute.*] entry from a subdirectory when --workdir is defaulted",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const created = yield* makeComputeProject({
          "supabase/config.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            {
              project_id: "demo",
              compute: { api: { runtime: "node", size: "2gb" } },
            },
          ),
        });
        const sub = path.join(created.dir, "nested", "dir");
        yield* fs.makeDirectory(sub, { recursive: true });

        const resolved = yield* resolveWorkdir(Option.none(), Option.none(), sub, path);
        const { layer, out } = setupCompute({
          workdir: resolved.workdir,
          explicitWorkdir: resolved.explicit,
          routes: { [listRoute]: { status: 200, body: { data: [] } } },
        });

        return yield* Effect.gen(function* () {
          yield* computeList({ remote: Option.none(), projectRef: Option.none() });

          const row = out.stdoutText.split("\n").find((line) => line.includes("api"));
          expect(row).toBeDefined();
          expect(row).toContain("not deployed");
          expect(row).toContain("node");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "does not discover the same config.json-only entry when --workdir is explicit (preserves bare-directory scaffolding semantics)",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const created = yield* makeComputeProject({
          "supabase/config.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            {
              project_id: "demo",
              compute: { api: { runtime: "node", size: "2gb" } },
            },
          ),
        });
        const sub = path.join(created.dir, "nested", "dir");
        yield* fs.makeDirectory(sub, { recursive: true });

        const { layer, out } = setupCompute({
          workdir: sub,
          explicitWorkdir: true,
          routes: { [listRoute]: { status: 200, body: { data: [] } } },
        });

        return yield* Effect.gen(function* () {
          yield* computeList({ remote: Option.none(), projectRef: Option.none() });

          expect(out.stdoutText).not.toContain("api");
          expect(out.stdoutText).toContain("No compute found.");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

describeComputeTargetSelection("compute list", {
  routes: (ref) => ({ [`GET /v2/projects/${ref}/compute`]: { status: 200, body: { data: [] } } }),
  run: (flags) => computeList(flags),
});
