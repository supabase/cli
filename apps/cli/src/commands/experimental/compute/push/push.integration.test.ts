import { BunServices } from "@effect/platform-bun";
import { gunzipSync } from "node:zlib";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Predicate, Schedule, FileSystem, Path, Schema } from "effect";
import {
  makeComputeProject,
  seedLinkedComputeProject,
  setupCompute,
  type ComputeSetupOptions,
  computeResource,
  computeRoute,
  COMPUTE_PROJECT_REF,
  type ComputeHttpRoutes,
} from "../../../../../tests/helpers/compute.ts";
import { configValuesLayer } from "../../../../../tests/helpers/config-values-layer.ts";
import { describeHostedConsent } from "../../../../../tests/helpers/hosted-consent.ts";
import { describeComputeTargetSelection } from "../../../../../tests/helpers/compute-target-selection.ts";
import { assertPermissionDrift } from "../../../../../tests/helpers/permission-drift.ts";
import { projectResponse } from "../../../../../tests/helpers/permission-real-layers.ts";
import { ProjectRefNotLinkedError } from "../../../../config/project-ref.errors.ts";
import { ComputeEnvNotSupportedError } from "../compute.errors.ts";
import {
  NoComputeToDeployError,
  UnknownComputeExposureError,
  UnknownComputeRuntimeError,
  UnknownComputeSizeError,
  ComputeBuildFailedError,
  ComputeBuildTimeoutError,
  ComputeProjectNotFoundError,
  ComputeRouteNotFoundError,
  ComputeUnavailableError,
  ComputeSourceEscapingLinkError,
  ComputeSourceMissingError,
  ComputeUploadFailedError,
  InvalidComputeExcludeError,
  MissingComputeExposureError,
  UnknownComputeSecretsScopeError,
  InvalidComputeLegacyBundlingError,
  ComputeJwtNotEnforcedError,
  InvalidComputeMainError,
} from "../../../../shared/compute/compute.errors.ts";
import { computePush } from "./push.handler.ts";
import { computePushCommand } from "./push.command.ts";
import type { ComputePushFlags } from "./push.command.ts";

const setupPush = (options: ComputeSetupOptions) => setupCompute({ yes: true, ...options });

const UPLOAD_URL = "https://storage.example/deploy-context/api.tar.gz?signed";
const UPLOAD_ID = "cafe0000000000000000000000000000";

/** Polls run with no delay so a build sequence resolves at test speed. */
const IMMEDIATE = Schedule.recurs(20);

const uploadSlot = {
  data: {
    type: "project_compute_instance_upload",
    id: UPLOAD_ID,
    attributes: { url: UPLOAD_URL, method: "PUT", expires_at: "2026-08-12T00:15:00Z" },
  },
};

const deployRequest = Schema.Struct({
  data: Schema.Struct({
    type: Schema.String,
    attributes: Schema.Struct({
      spec: Schema.Struct({
        runtime: Schema.optionalKey(Schema.String),
        main: Schema.optionalKey(Schema.String),
        size: Schema.String,
        exposure: Schema.String,
        secrets_scope: Schema.Union([
          Schema.String,
          Schema.Array(Schema.Struct({ secret_name: Schema.String })),
        ]),
        instances: Schema.Finite,
      }),
      context_upload_id: Schema.String,
    }),
  }),
});
const decodeDeploy = (body: string) =>
  Schema.decodeEffect(Schema.fromJsonString(deployRequest))(body);

function flags(overrides: Partial<ComputePushFlags> = {}): ComputePushFlags {
  return {
    names: ["api"],
    instances: Option.none(),
    exposure: Option.none(),
    noWait: false,
    legacySourceTreeBundling: false,
    remote: Option.none(),
    projectRef: Option.none(),
    secretsScope: Option.none(),
    secretsScopeCustom: Option.none(),
    ...overrides,
  };
}

function project(files: Readonly<Record<string, string>> = {}) {
  return makeComputeProject({
    "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\n`,
    "supabase/compute/api/index.js": "export default { fetch: () => new Response('ok') };\n",
    ...files,
  });
}

function routes(overrides: ComputeHttpRoutes = {}): ComputeHttpRoutes {
  return {
    [`POST ${computeRoute("/api/uploads")}`]: { status: 201, body: uploadSlot },
    "PUT /deploy-context/api.tar.gz": { status: 200 },
    [`POST ${computeRoute("/api/deploy")}`]: {
      status: 202,
      body: { data: computeResource({ name: "api", runtime: "node", buildState: "building" }) },
    },
    [`GET ${computeRoute("/api")}`]: {
      status: 200,
      body: {
        data: computeResource({
          name: "api",
          runtime: "node",
          buildState: "active",
          imageVersion: "v1",
        }),
      },
    },
    ...overrides,
  };
}

/**
 * Whether the current user can still list `path` after it was chmod-ed shut.
 * Root ignores the permission bits, and CI sometimes runs as root, so the
 * permission test below asserts the opposite outcome instead of skipping.
 */
function push(flagOverrides: Partial<ComputePushFlags> = {}) {
  // Both schedules are injected: the outer poll and the per-read retry. The
  // production retry is spaced in seconds, so leaving it in place made the
  // transient-failure test wait on a real clock.
  return computePush(flags(flagOverrides), {
    pollSchedule: IMMEDIATE,
    pollRetrySchedule: IMMEDIATE,
  });
}

describe("compute push", () => {
  it.effect("packages, uploads, deploys and waits for the build to settle", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        expect(http.routeKeys).toEqual([
          `POST ${computeRoute("/api/uploads")}`,
          "PUT /deploy-context/api.tar.gz",
          `POST ${computeRoute("/api/deploy")}`,
          `GET ${computeRoute("/api")}`,
        ]);
        assertPermissionDrift({
          command: "compute push",
          variant: { computeEnabled: true },
          activeFlags: { "no-wait": false },
          requests: http.driftRequests,
          exact: true,
        });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect(yield* decodeDeploy(deploy?.body ?? "{}")).toEqual({
          data: {
            type: "project_compute_instance",
            attributes: {
              spec: {
                runtime: "node",
                size: "2gb-1vcpu",
                exposure: "public",
                secrets_scope: "all",
                instances: 1,
              },
              context_upload_id: UPLOAD_ID,
            },
          },
        });

        const upload = http.requests.find((request) => request.method === "PUT");
        expect(upload?.byteLength).toBeGreaterThan(0);

        expect(out.stdoutText).toContain("Deployed Compute api");
        expect(out.stdoutText).toContain("Runtime");
        expect(out.stdoutText).toContain(
          `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/api`,
        );
        expect(out.stdoutText).toContain("v1");
        // The build settled, so there is nothing left to follow up on.
        expect(out.stderrText).not.toContain("supabase compute status api");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("returns once the deploy is accepted when --no-wait is passed", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ noWait: true });

        expect(http.routeKeys).toEqual([
          `POST ${computeRoute("/api/uploads")}`,
          "PUT /deploy-context/api.tar.gz",
          `POST ${computeRoute("/api/deploy")}`,
        ]);
        assertPermissionDrift({
          command: "compute push",
          variant: { computeEnabled: true },
          activeFlags: { "no-wait": true },
          requests: http.driftRequests,
          exact: true,
        });
        expect(() =>
          assertPermissionDrift({
            command: "compute push",
            variant: { computeEnabled: true },
            activeFlags: { "no-wait": true },
            requests: [
              ...http.driftRequests,
              { method: "GET", url: `https://api.supabase.com${computeRoute("/api")}` },
            ],
          }),
        ).toThrow(/condition doesn't hold/);

        expect(out.stdoutText).toContain("Deployed Compute api");
        // No image exists yet, so the row is dropped rather than rendered empty.
        expect(out.stdoutText).not.toContain("Image");
        expect(out.stderrText).toContain("supabase compute status api");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("picks the project, deploys the compute and records the linked project", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupCompute({
        workdir: repo.dir,
        realLayers: true,
        interactive: true,
        promptSelectResponses: [COMPUTE_PROJECT_REF],
        routes: routes({
          "GET /v1/projects": { status: 200, body: [projectResponse(COMPUTE_PROJECT_REF)] },
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}`]: {
            status: 200,
            body: projectResponse(COMPUTE_PROJECT_REF),
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* push({ noWait: true });

        expect(http.routeKeys).toEqual([
          "GET /v1/projects",
          `POST ${computeRoute("/api/uploads")}`,
          "PUT /deploy-context/api.tar.gz",
          `POST ${computeRoute("/api/deploy")}`,
          `GET /v1/projects/${COMPUTE_PROJECT_REF}`,
        ]);
        expect(out.promptSelectCalls).toHaveLength(1);
        expect(out.stdoutText).toContain("Deployed Compute api");
        expect(yield* fs.exists(`${repo.dir}/supabase/.temp/linked-project.json`)).toBe(true);
        assertPermissionDrift({
          command: "compute push",
          variant: { computeEnabled: true },
          activeFlags: { "no-wait": true },
          requests: http.driftRequests,
          exact: true,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `V2DeployAWorkerOutput` permits a terminal state on the deploy response
  // itself, and that verdict is this deploy's. A poll on top of it can only
  // contradict it — `awaitComputeBuild` reads a post-deploy 404 as "still
  // building", so an already-settled deploy would burn the poll budget and
  // surface as a timeout instead of the answer the platform already gave.
  describe("honours a terminal deploy response instead of polling", () => {
    const settledOnDeploy = (repoDir: string, state: "active" | "failed") =>
      setupPush({
        workdir: repoDir,
        routes: routes({
          [`POST ${computeRoute("/api/deploy")}`]: {
            status: 202,
            body: {
              data: computeResource({
                name: "api",
                runtime: "node",
                buildState: state,
                ...(state === "active" ? { imageVersion: "v1" } : {}),
              }),
            },
          },
        }),
      });

    it.effect("reports a deploy that came back already active", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out, http } = settledOnDeploy(repo.dir, "active");

        return yield* Effect.gen(function* () {
          yield* push();

          expect(http.routeKeys).not.toContain(`GET ${computeRoute("/api")}`);
          expect(out.stdoutText).toContain("Deployed Compute api");
          expect(out.stdoutText).toContain("v1");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("fails on a deploy that came back already failed", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, http } = settledOnDeploy(repo.dir, "failed");

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeBuildFailedError);
          expect(http.routeKeys).not.toContain(`GET ${computeRoute("/api")}`);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  it.effect("omits the runtime for a Dockerfile compute and builds from the uploaded context", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "dockerfile"\n`,
        "supabase/compute/api/Dockerfile": "FROM node:24-alpine\nEXPOSE 8080\n",
      });
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", buildState: "active" }) },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        const attributes = yield* decodeDeploy(deploy?.body ?? "{}").pipe(
          Effect.map((request) => request.data.attributes),
        );
        expect(attributes.spec).toEqual({
          size: "2gb-1vcpu",
          exposure: "public",
          secrets_scope: "all",
          instances: 1,
        });
        expect(attributes.context_upload_id).toBe(UPLOAD_ID);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("guesses the runtime for a directory with no config entry and says so", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n`,
        "supabase/compute/api/package.json": "{}\n",
      });
      const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ exposure: Option.some("private") });

        expect(out.stderrText).toContain("guessed node");
        expect(out.stderrText).toContain("found package.json");
        expect(out.stderrText).toContain("is required for an unconfigured source directory");

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.runtime).toBe(
          "node",
        );
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
          "private",
        );
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.secrets_scope).toBe(
          "all",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses an unconfigured source without an explicit exposure", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n`,
        "supabase/compute/api/package.json": "{}\n",
      });
      const { layer, http, out } = setupPush({ workdir: repo.dir, routes: routes() });
      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);
        expect(Predicate.isTagged(error, "MissingComputeExposureError")).toBe(true);
        expect(http.requests).toHaveLength(0);
        expect(out.stderrText).not.toContain("guessed");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "refuses a mixed batch before deployment and lets the user target the unconfigured service",
    () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "private"\n`,
          "supabase/compute/web/package.json": "{}\n",
        });
        const { layer, http, out } = setupPush({
          workdir: repo.dir,
          routes: routes({
            [`POST ${computeRoute("/web/uploads")}`]: { status: 201, body: uploadSlot },
            [`POST ${computeRoute("/web/deploy")}`]: {
              status: 202,
              body: {
                data: computeResource({
                  name: "web",
                  runtime: "node",
                  exposure: "public",
                  buildState: "active",
                }),
              },
            },
          }),
        });

        return yield* Effect.gen(function* () {
          const error = yield* push({
            names: [],
            remote: Option.some({ _tag: "Ref", ref: COMPUTE_PROJECT_REF }),
          }).pipe(Effect.flip);
          expect(error).toBeInstanceOf(MissingComputeExposureError);
          expect(error).toMatchObject({
            suggestion: expect.stringContaining(
              `push web --exposure public --remote=${COMPUTE_PROJECT_REF}`,
            ),
          });
          expect(http.requests).toHaveLength(0);
          expect(out.stderrText).not.toContain("guessed");
          expect(out.stderrText).not.toContain("Deploying Compute");

          yield* push({ names: ["web"], exposure: Option.some("public"), noWait: true });
          const deployments = http.requests.filter((request) => request.url.endsWith("/deploy"));
          expect(deployments).toHaveLength(1);
          expect(deployments[0]?.url).toContain(computeRoute("/web/deploy"));
          const body = yield* decodeDeploy(deployments[0]?.body ?? "{}");
          expect(body.data.attributes.spec.exposure).toBe("public");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `[compute.*] runtime` and `size` are plain strings in the config schema, so
  // an unrecognized value reaches the handler rather than failing the parse.
  // Naming the accepted values beats echoing a schema error, and the refusal
  // has to land before anything is packaged or uploaded.
  it.effect("names the runtimes on offer when config records one it does not know", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "cobol"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(UnknownComputeRuntimeError);
        expect(error).toMatchObject({
          detail: expect.stringContaining("cobol"),
          suggestion: expect.stringContaining("dockerfile, node, deno"),
        });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("names the sizes on offer when config records one it does not know", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "huge"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(UnknownComputeSizeError);
        expect(error).toMatchObject({
          detail: expect.stringContaining("huge"),
          suggestion: expect.stringContaining("2gb, 4gb"),
        });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("sends the recorded size and the requested instance count", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "4gb"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ instances: Option.some(3) });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec).toEqual({
          runtime: "node",
          size: "4gb-2vcpu",
          exposure: "public",
          secrets_scope: "all",
          instances: 3,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("keeps a compute scaled at the count recorded in config", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\ninstances = 4\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.instances).toBe(4);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("lets --instances override the recorded count for one deploy", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\ninstances = 4\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ instances: Option.some(1) });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.instances).toBe(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The whole point of recording it: every deploy sends a complete spec, so a
  // compute deliberately made private has to stay private across pushes rather
  // than being re-exposed by the next one.
  it.effect("keeps a compute private when config records it that way", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "private"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
          "private",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Hand-written config, so the casing is the user's own — `PRIVATE` plainly
  // means `private`, and the canonical form is what gets sent.
  it.effect("reads a recorded exposure case-insensitively", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "PRIVATE"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
          "private",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("lets --exposure override the recorded exposure for one deploy", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "private"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ exposure: Option.some("public") });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
          "public",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `[compute.*] exposure` is a plain string in the config schema, so a typo
  // reaches the handler. Coercing it to the default would deploy a `privat`
  // compute to the whole internet — refused before anything is packaged instead.
  it.effect("names the exposures on offer when config records one it does not know", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "privat"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(UnknownComputeExposureError);
        expect(error).toMatchObject({
          detail: expect.stringContaining("privat"),
          suggestion: expect.stringContaining("public, private"),
        });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The blank case, which reads as "not recorded" if the config reader collapses
  // it: absent means the `public` default, so a compute whose config plainly
  // tried to say something would go to the whole internet. Refused like any
  // other value the CLI does not recognize.
  it.effect("refuses a blank recorded exposure instead of defaulting it to public", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = ""\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(UnknownComputeExposureError);
        // Named as blank rather than as an unknown `""`, which reads like a
        // parser quirk instead of an empty key.
        expect(error).toMatchObject({
          detail: expect.stringContaining("blank exposure"),
          suggestion: expect.stringContaining("public, private"),
        });
        // Nothing was packaged, uploaded or deployed — least of all publicly.
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `--exposure` decides one deploy and nothing writes it down. Every deploy
  // sends a complete spec, so a compute taken off the internet by the flag goes
  // back on it at the next bare push — quietly, unless the run says so.
  describe("says when --exposure will not outlive the deploy", () => {
    const pushWith = (config: string, exposure: "public" | "private") => {
      return Effect.gen(function* () {
        const repo = yield* project({ "supabase/config.toml": config });
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });
        return { layer, out, run: () => push({ exposure: Option.some(exposure) }) };
      });
    };

    it.effect("nudges when the config records nothing", () =>
      Effect.gen(function* () {
        const { layer, out, run } = yield* pushWith(
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n`,
          "private",
        );

        return yield* Effect.gen(function* () {
          yield* run();

          expect(out.stderrText).toContain("records no exposure for api");
          // The exact line to set, the way the runtime guess names its own.
          expect(out.stderrText).toContain('[compute.api] exposure = "private"');
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("nudges when the config records the opposite", () =>
      Effect.gen(function* () {
        const { layer, out, run } = yield* pushWith(
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "public"\n`,
          "private",
        );

        return yield* Effect.gen(function* () {
          yield* run();

          expect(out.stderrText).toContain('records exposure = "public"');
          expect(out.stderrText).toContain('exposure = "private"');
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // A recorded value the CLI cannot read is not `chosen` either: the next bare
    // push refuses rather than deploying, which is still not what this run did.
    it.effect("nudges when the config records something it cannot read", () =>
      Effect.gen(function* () {
        const { layer, out, run } = yield* pushWith(
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "privat"\n`,
          "private",
        );

        return yield* Effect.gen(function* () {
          yield* run();

          expect(out.stderrText).toContain('records exposure = "privat"');
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // Nothing drifts, so nothing to say — the flag restated what the config
    // already holds, case-insensitively.
    it.effect("stays quiet when the config already agrees", () =>
      Effect.gen(function* () {
        const { layer, out, run } = yield* pushWith(
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "PRIVATE"\n`,
          "private",
        );

        return yield* Effect.gen(function* () {
          yield* run();

          expect(out.stderrText).not.toContain("applies to this deploy only");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // The same non-drift, reached the other way: no recorded exposure and a flag
    // naming the default a bare push would have picked anyway.
    it.effect("stays quiet when the flag restates the default", () =>
      Effect.gen(function* () {
        const { layer, out, run } = yield* pushWith(
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n`,
          "public",
        );

        return yield* Effect.gen(function* () {
          yield* run();

          expect(out.stderrText).not.toContain("applies to this deploy only");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  // The flag is the authority for the deploy it runs, so an unrecognized
  // recorded value it replaces is moot rather than fatal.
  it.effect("lets --exposure stand in for an exposure config records badly", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nexposure = "privat"\n`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ exposure: Option.some("private") });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
          "private",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads the compute secrets_scope defined on config", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsecrets_scope = "none"`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.secrets_scope).toBe(
          "none",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads the compute secrets_scope defined on config as array", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsecrets_scope = ["STRIPE_KEY", "ANTHROPIC_KEY"]`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect(
          (yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.secrets_scope,
        ).toStrictEqual([{ secret_name: "STRIPE_KEY" }, { secret_name: "ANTHROPIC_KEY" }]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("lets --secrets-scope overrided the defined secrets_scope", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsecrets_scope = "all"`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ secretsScope: Option.some("supabase") });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.secrets_scope).toBe(
          "supabase",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("lets --secrets-scope overrided the defined secrets_scope as array", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsecrets_scope = "all"`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ secretsScopeCustom: Option.some(["STRIPE_KEY", "ANTHROPIC_KEY"]) });

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect(
          (yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.secrets_scope,
        ).toStrictEqual([{ secret_name: "STRIPE_KEY" }, { secret_name: "ANTHROPIC_KEY" }]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses an invalid secrets_scope defined on config", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsecrets_scope = "meow"`,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(UnknownComputeSecretsScopeError);
        expect(error).toMatchObject({
          detail: expect.stringContaining("meow"),
          suggestion: expect.stringContaining("all, supabase, none"),
        });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("polls until the build leaves `building`", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: [
            {
              status: 200,
              body: { data: computeResource({ name: "api", buildState: "building" }) },
            },
            {
              status: 200,
              body: { data: computeResource({ name: "api", buildState: "building" }) },
            },
            {
              status: 200,
              body: {
                data: computeResource({ name: "api", buildState: "active", imageVersion: "v2" }),
              },
            },
          ],
        }),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        const polls = http.routeKeys.filter((key) => key === `GET ${computeRoute("/api")}`);
        expect(polls).toHaveLength(3);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails with the build's own reason when the build fails", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: {
              data: computeResource({
                name: "api",
                buildState: "failed",
                stateReason: "error building image: exit status 1",
              }),
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeBuildFailedError);
        expect(error).toMatchObject({
          detail: expect.stringContaining("error building image"),
          suggestion: expect.stringContaining("supabase compute push api"),
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The reason is optional in the API contract, so the detail has to read as a
  // sentence without one rather than trailing a bare colon.
  it.effect("reports a failed build that came with no reason", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", runtime: "node", buildState: "failed" }) },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeBuildFailedError);
        expect(error).toMatchObject({ detail: `The build for "api" failed.` });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The accepted spec is the platform's answer, not the request echoed back — so
  // a compute the platform did not expose has no URL to print even when the deploy
  // asked for `public`, and inventing one from the ref would name an address
  // that does not resolve.
  it.effect("omits the URL for a compute the platform did not expose publicly", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: {
              data: computeResource({
                name: "api",
                runtime: "node",
                buildState: "active",
                exposure: "private",
              }),
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        expect(out.stdoutText).toContain("Deployed Compute api");
        expect(out.stdoutText).toContain("private");
        expect(out.stdoutText).not.toContain("https://");
        expect(out.stdoutText).not.toContain("URL");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The schedules every other test injects are a seam: the command itself calls
  // the handler with no options at all. The stubbed compute settles on the first
  // poll, so the production schedules never get to space anything out.
  it.effect("deploys when called the way the command wires it, with no test seams", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* computePush(flags());

        expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
        expect(out.stdoutText).toContain("Deployed Compute api");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("stops waiting on a build that never settles, and says where to look", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", buildState: "building" }) },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* computePush(flags(), {
          pollSchedule: Schedule.recurs(2),
        }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeBuildTimeoutError);
        expect(error).toMatchObject({
          suggestion: expect.stringContaining("supabase compute status api"),
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  describe("carries an explicit --remote=<ref> into its hints", () => {
    const unlinked = (repoDir: string, routeOverrides = {}) =>
      setupPush({
        workdir: repoDir,
        linked: false,
        routes: routes(routeOverrides),
      });
    const withRef: Partial<ComputePushFlags> = {
      remote: Option.some({ _tag: "Ref", ref: COMPUTE_PROJECT_REF }),
    };

    it.effect("in the still-building trailer under --no-wait", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = unlinked(repo.dir);

        return yield* Effect.gen(function* () {
          yield* push({ ...withRef, noWait: true });

          expect(out.stderrText).toContain(
            `supabase compute status api --remote=${COMPUTE_PROJECT_REF}`,
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("in the failed-build retry suggestion", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer } = unlinked(repo.dir, {
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", runtime: "node", buildState: "failed" }) },
          },
        });

        return yield* Effect.gen(function* () {
          const error = yield* push(withRef).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeBuildFailedError);
          expect(error).toMatchObject({
            suggestion: expect.stringContaining(
              `supabase compute push api --remote=${COMPUTE_PROJECT_REF}`,
            ),
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("in the give-up-waiting suggestion", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer } = unlinked(repo.dir, {
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", buildState: "building" }) },
          },
        });

        return yield* Effect.gen(function* () {
          const error = yield* computePush(flags(withRef), {
            pollSchedule: Schedule.recurs(2),
          }).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeBuildTimeoutError);
          expect(error).toMatchObject({
            suggestion: expect.stringContaining(
              `supabase compute status api --remote=${COMPUTE_PROJECT_REF}`,
            ),
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // The mirror image: when the link supplied the ref, repeating it back is
    // noise on a command that already resolves to the right project.
    it.effect("but leaves it off when the link supplied the ref", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push({ noWait: true });

          expect(out.stderrText).toContain("supabase compute status api");
          expect(out.stderrText).not.toContain("--remote");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  it.effect("fails before deploying when the presigned upload is rejected", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({ "PUT /deploy-context/api.tar.gz": { status: 403, body: "expired" } }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeUploadFailedError);
        expect(http.routeKeys).not.toContain(`POST ${computeRoute("/api/deploy")}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `config.json` is a supported project format. `push` only reads the compute
  // section, so it has to honour one: loading TOML-only left the section empty,
  // which meant a guessed runtime and default size and instance count for a
  // compute that had configured all three.
  // The context is already uploaded by the time the deploy is refused, so the
  // failure has to be reported as the deploy's, not the upload's.
  it.effect("reports a rejected deploy after the context has been uploaded", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/deploy")}`]: { status: 500, body: { message: "boom" } },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(Predicate.isTagged(error, "ComputeApiUnexpectedStatusError")).toBe(true);
        expect(http.routeKeys).toContain("PUT /deploy-context/api.tar.gz");
        expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("deploys a compute configured in config.json, not just config.toml", () =>
    Effect.gen(function* () {
      const created = yield* makeComputeProject({
        "supabase/config.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          project_id: "demo",
          compute: { api: { runtime: "node", size: "2gb", instances: 3 } },
        }),
        "supabase/compute/api/index.js": "export default { fetch: () => new Response('ok') };\n",
      });
      const { layer, http, out } = setupPush({ workdir: created.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
        expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec).toEqual({
          runtime: "node",
          size: "2gb-1vcpu",
          exposure: "public",
          secrets_scope: "all",
          instances: 3,
        });
        // Every value came from config, so nothing was inferred from the files.
        expect(out.stderrText).not.toContain("guessed");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The presigned URL's query string is a write-capable credential, so it must
  // not ride along in the error text — which rules out the library's own
  // `HttpClientError.message`, since that appends the method and URL that
  // failed. A transport failure is the case that would carry it.
  it.effect("keeps the presigned signature out of an upload transport failure", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          "PUT /deploy-context/api.tar.gz": { transportError: "connection reset by peer" },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeUploadFailedError);
        expect(error.detail).toContain("connection reset by peer");
        expect(error.detail).not.toContain("signed");
        expect(error.detail).not.toContain(UPLOAD_URL);
        expect(http.routeKeys).not.toContain(`POST ${computeRoute("/api/deploy")}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // These all arrive as a 404 on the same route; only `error.code` separates
  // them, so they are asserted against the bodies the API really sends rather
  // than a shape of our own invention. Until the Management API ships
  // `not_found.compute.not_enabled`, an unenrolled project answers the shared
  // `generic_not_found`, which no branch claims — so the first pins the
  // fallback that carries the alpha refusal until then.
  it.effect("still reports the alpha refusal's pre-rollout body as unavailable", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/uploads")}`]: {
            status: 404,
            body: {
              error: {
                code: "generic_not_found",
                message: "Compute is not available for this project",
              },
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeUnavailableError);
        expect(error).toMatchObject({ suggestion: expect.stringContaining("private alpha") });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reports the alpha refusal's own code as unavailable, not as a missing project", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/uploads")}`]: {
            status: 404,
            body: {
              error: {
                code: "not_found.compute.not_enabled",
                message: "Compute is not available for this project",
              },
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeUnavailableError);
        expect(error).toMatchObject({ suggestion: expect.stringContaining("private alpha") });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("points at the project ref when no such project exists", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/uploads")}`]: {
            status: 404,
            body: { error: { code: "not_found", message: "Not Found" } },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeProjectNotFoundError);
        expect(error.suggestion).not.toContain("private alpha");
        expect(error.suggestion).toContain("supabase link");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("names the unserved route instead of the project when the API has no such route", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/uploads")}`]: {
            status: 404,
            body: {
              error: {
                code: "not_found",
                message: `Cannot POST /v2/projects/${COMPUTE_PROJECT_REF}/compute/api/uploads`,
              },
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeRouteNotFoundError);
        expect(error.suggestion).not.toContain("supabase link");
        expect(error.suggestion).not.toContain("private alpha");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("keeps the enrolment answer for a 404 body it does not recognize", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`POST ${computeRoute("/api/uploads")}`]: { status: 404, body: { unexpected: true } },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeUnavailableError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails when the compute has no source on disk", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({});
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api"), {
        recursive: true,
        force: true,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeSourceMissingError);
        // `api` is under `[compute.api]`, and `new` refuses a name the config
        // already carries — so the answer is the absent directory, not a scaffold.
        expect(error.suggestion).not.toContain("compute new");
        expect(error.suggestion).toContain("supabase/compute/api and add your compute's code");
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses an empty source directory instead of deploying nothing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({});
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api", "index.js"), {
        force: true,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeSourceMissingError);
        expect(error.detail).toContain("is empty");
        // `compute new` defines no `--force`, and refuses both a name already in
        // `config.toml` and a directory that is not empty — so recovery advice
        // that names it would answer with a second error instead of a fix.
        expect(error.suggestion).not.toContain("--force");
        expect(error.suggestion).not.toContain("compute new");
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The one case `compute new` really does answer: a name that reached `push`
  // from argv alone, with no `[compute.<name>]` entry and nothing on disk.
  // Names are only validated as DNS labels before dispatch, so this is
  // reachable — a typo, or a compute nobody has scaffolded yet.
  it.effect("offers to scaffold a compute the config has never heard of", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/config.toml": 'project_id = "demo"\n' });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api"), {
        recursive: true,
        force: true,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeSourceMissingError);
        expect(error).toMatchObject({
          suggestion: expect.stringContaining("supabase compute new api"),
        });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A compute whose `source` points somewhere that is not there: the path in
  // config is as likely to be the mistake as the absent directory, so the
  // suggestion names both.
  it.effect("points at the config entry when a configured source is missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsource = "./services/api"\n`,
      });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api"), {
        recursive: true,
        force: true,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeSourceMissingError);
        expect(error.suggestion).not.toContain("compute new");
        expect(error.suggestion).toContain("[compute.api]");
        expect(error.suggestion).toContain("source");
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A file sitting where the source directory should be is not a missing
  // compute: the path is occupied, and `compute new` refuses a destination that
  // exists and is not a directory, so pointing there would answer with a second
  // error.
  it.effect("reports a file at the source path as not a directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({});
      const source = path.join(repo.dir, "supabase", "compute", "api");
      yield* fs.remove(source, { recursive: true, force: true });
      yield* fs.writeFileString(source, "not a directory");
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeSourceMissingError);
        expect(error.detail).toContain("is not a directory");
        expect(error.detail).not.toContain("There is no compute source");
        expect(error.suggestion).not.toContain("compute new");
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // "Cannot read it" and "it is not there" want opposite things from the user,
  // and `Effect.option` on the stat collapsed them into the second — so an
  // unreadable source was reported as an unscaffolded compute, with a suggestion
  // to run `compute new` over a path that is already occupied. A symlink loop
  // is the cheapest stat failure that is not a missing path, and unlike a
  // chmod it behaves the same when the suite runs as root.
  it.effect("reports an unstattable source rather than calling it missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({});
      const source = path.join(repo.dir, "supabase", "compute", "api");
      yield* fs.remove(source, { recursive: true, force: true });
      yield* fs.symlink("api", source);
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).not.toBeInstanceOf(ComputeSourceMissingError);
        expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Same rule one line down: `orElseSucceed([])` on the read reported a
  // directory the CLI cannot open as a directory with nothing in it.
  it.effect("reports an unreadable source rather than calling it empty", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({});
      const source = path.join(repo.dir, "supabase", "compute", "api");
      yield* Effect.acquireRelease(fs.chmod(source, 0o000), () =>
        fs.chmod(source, 0o700).pipe(Effect.orDie),
      );
      // Probed before the run, not inside it: root ignores the permission bits, so
      // the deploy would succeed, and `Effect.flip` turns a success into a failure
      // — the branch below would never be reached to handle that case.
      const unreadable = !(yield* fs.readDirectory(source).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        if (!unreadable) {
          yield* push();
          expect(http.requests.length).toBeGreaterThan(0);
          return;
        }

        const error = yield* push().pipe(Effect.flip);

        expect(error).not.toBeInstanceOf(ComputeSourceMissingError);
        expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Packaging stores symlinks rather than following them, so a link out of the
  // tree would package a path the build cannot resolve. It is refused while
  // packaging — before a slot is minted — so nothing is uploaded for a context
  // that could never build.
  it.effect("refuses a source that links outside itself, before minting a slot", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      yield* fs.symlink(
        "../../config.toml",
        path.join(repo.dir, "supabase", "compute", "api", "escape.toml"),
      );
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeSourceEscapingLinkError);
        expect(error).toMatchObject({ detail: expect.stringContaining("escape.toml") });
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("rides out a transient failure while polling the build", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: [
            { status: 500, body: { message: "blip" } },
            {
              status: 200,
              body: { data: computeResource({ name: "api", buildState: "active" }) },
            },
          ],
        }),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        // The blip was retried rather than aborting a deploy already in flight.
        expect(
          http.routeKeys.filter((key) => key === `GET ${computeRoute("/api")}`).length,
        ).toBeGreaterThan(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("surfaces a permanent poll failure on the first read instead of retrying it", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 404,
            body: {
              error: {
                code: "not_found.compute.not_enabled",
                message: "Compute is not available for this project",
              },
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        // A real retry schedule: a verdict the retry cannot change must not hold
        // the poll open for its whole window.
        const error = yield* computePush(flags(), {
          pollSchedule: IMMEDIATE,
          pollRetrySchedule: Schedule.recurs(3),
        }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeUnavailableError);
        expect(http.routeKeys.filter((key) => key === `GET ${computeRoute("/api")}`)).toHaveLength(
          1,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("acts on the workdir's project, not the process's directory", () =>
    Effect.gen(function* () {
      // `--workdir`/`SUPABASE_WORKDIR` names the project every command acts
      // on, so the compute discovered here comes from that tree even though the
      // process is somewhere else entirely.
      const repo = yield* project();
      const elsewhere = yield* makeComputeProject();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        cwd: elsewhere.dir,
        routes: routes(),
      });

      return yield* Effect.gen(function* () {
        yield* push({ names: [] });

        expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("deploys every compute in the project when none are named", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n\n[compute.web]\nruntime = "node"\n`,
        "supabase/compute/web/index.js": "export default {};\n",
      });
      const { layer, out, http } = setupPush({
        workdir: repo.dir,
        routes: {
          ...routes(),
          [`POST ${computeRoute("/web/uploads")}`]: { status: 201, body: uploadSlot },
          [`POST ${computeRoute("/web/deploy")}`]: {
            status: 202,
            body: {
              data: computeResource({ name: "web", runtime: "node", buildState: "building" }),
            },
          },
          [`GET ${computeRoute("/web")}`]: {
            status: 200,
            body: { data: computeResource({ name: "web", runtime: "node", buildState: "active" }) },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* push({ names: [] });

        // Both deployed, in a stable (sorted) order.
        expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
        expect(http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(http.routeKeys.indexOf(`POST ${computeRoute("/api/deploy")}`)).toBeLessThan(
          http.routeKeys.indexOf(`POST ${computeRoute("/web/deploy")}`),
        );
        expect(out.stdoutText).toContain("web");
        // Each compute is announced with its place in the run, and the run closes
        // by naming everything it deployed.
        expect(out.stderrText).toContain("Deploying Compute 1/2: api");
        expect(out.stderrText).toContain("Deploying Compute 2/2: web");
        expect(out.stdoutText).toContain(
          `Deployed 2 Compute to project ${COMPUTE_PROJECT_REF}: api, web`,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The other half of that stat: an entry that is there but cannot be read is a
  // real filesystem problem, not a name to skip. Dropping it would deploy a
  // subset of the project and report success. Root ignores the permission bits,
  // and CI sometimes runs as root, so this asserts the outcome that actually
  // applies rather than skipping.
  it.effect("fails rather than skipping a compute entry it cannot stat", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const computeRoot = path.join(repo.dir, "supabase", "compute");
      // Readable, so the listing still names `api`; not traversable, so stat-ing
      // anything inside it fails with a permission error.
      yield* Effect.acquireRelease(fs.chmod(computeRoot, 0o600), () =>
        fs.chmod(computeRoot, 0o700).pipe(Effect.orDie),
      );
      const stattable = yield* fs.stat(path.join(computeRoot, "api")).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        if (stattable) {
          yield* push({ names: [] });
          expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
          return;
        }
        const error = yield* push({ names: [] }).pipe(Effect.flip);

        expect(error).not.toBeInstanceOf(NoComputeToDeployError);
        expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A dangling link in the compute root is listed by the directory read but has
  // nothing to stat. Discovery skips it rather than failing the whole run over a
  // path that names no compute.
  it.effect("skips a dangling link in the compute root while discovering", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      yield* fs.symlink("nowhere", path.join(repo.dir, "supabase", "compute", "ghost"));
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push({ names: [] });

        expect(http.routeKeys).toContain(`POST ${computeRoute("/api/deploy")}`);
        expect(http.routeKeys.some((key) => key.includes("/ghost"))).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A bare `push` promises to deploy every compute in the project, and a compute
  // with no config entry is known only by its directory. Reading an unlistable
  // compute root as "no compute here" therefore answers a real filesystem
  // problem with "nothing to deploy" — the same absence-versus-unreadable
  // confusion as the source-directory guards, one level up.
  it.effect("fails rather than reporting an unlistable compute root as empty", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/config.toml": 'project_id = "demo"\n' });
      const computeRoot = path.join(repo.dir, "supabase", "compute");
      yield* Effect.acquireRelease(fs.chmod(computeRoot, 0o000), () =>
        fs.chmod(computeRoot, 0o700).pipe(Effect.orDie),
      );
      const listable = yield* fs.readDirectory(computeRoot).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push({ names: [] }).pipe(Effect.flip);

        if (listable) {
          // Root ignores the permission bits, so the root lists and `api` is found.
          expect(error).not.toBeInstanceOf(NoComputeToDeployError);
        } else {
          expect(error).not.toBeInstanceOf(NoComputeToDeployError);
          expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
          expect(http.requests).toHaveLength(0);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("names the compute a failed run never got to", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n\n[compute.web]\nruntime = "node"\n`,
        "supabase/compute/web/index.js": "export default {};\n",
      });
      const { layer, out, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          // `api` sorts first, so the run stops before `web` is ever touched.
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: {
              data: computeResource({
                name: "api",
                runtime: "node",
                buildState: "failed",
                stateReason: "error building image: exit status 1",
              }),
            },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        const error = yield* push({ names: [] }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeBuildFailedError);
        expect(out.stderrText).toContain("Not attempted: web");
        // Named rather than deployed: the run really did stop.
        expect(http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
        // No summary either — nothing finished.
        expect(out.stdoutText).not.toContain("Deployed 2 Compute");
        // Nothing was left running: a waiting run has no build in flight to name.
        expect(out.stderrText).not.toContain("Still building");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `runCli` drains success trailers only on exit code 0, so a later failure
  // discards the follow-up hint for a build that is still running — and the
  // failure does nothing to stop that build. The failure path has to say so.
  it.effect("names the builds a failed --no-wait run left running", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml":
          `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n` +
          `\n[compute.web]\nruntime = "node"\n\n[compute.zap]\nruntime = "node"\n`,
        "supabase/compute/web/index.js": "export default {};\n",
        "supabase/compute/zap/index.js": "export default {};\n",
      });
      const { layer, out, http } = setupPush({
        workdir: repo.dir,
        routes: routes({
          // The upload slot points at one URL for every compute, so `web` reuses
          // the `PUT` the default routes already stub.
          [`POST ${computeRoute("/web/uploads")}`]: { status: 201, body: uploadSlot },
          [`POST ${computeRoute("/web/deploy")}`]: {
            status: 202,
            body: { data: computeResource({ name: "web", runtime: "node", buildState: "failed" }) },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        // Alphabetical: `api` is accepted, `web` fails, `zap` is never reached.
        const error = yield* push({ names: [], noWait: true }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeBuildFailedError);
        expect(out.stderrText).toContain("Still building: api");
        expect(out.stderrText).toContain("Not attempted: zap");
        // In flight before never started: one is a thing to follow, the other a
        // thing to re-run.
        expect(out.stderrText.indexOf("Still building")).toBeLessThan(
          out.stderrText.indexOf("Not attempted"),
        );
        expect(http.routeKeys).not.toContain(`POST ${computeRoute("/zap/deploy")}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails when there are no compute to deploy at all", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/config.toml": `project_id = "demo"\n` });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute"), {
        recursive: true,
        force: true,
      });
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push({ names: [] }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(NoComputeToDeployError);
        expect(http.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("requires a linked project or an explicit --remote=<ref>", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupPush({ workdir: repo.dir, linked: false, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ProjectRefNotLinkedError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("packages a --source compute from where its code actually lives", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsource = "packages/api"\n`,
        "packages/api/index.js": "export default {};\n",
      });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute"), {
        recursive: true,
        force: true,
      });
      const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push();

        expect(out.stdoutText).toContain("Deployed Compute api");
        expect(out.stdoutText).toContain("Runtime");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("emits a structured result in json mode", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupPush({
        workdir: repo.dir,
        format: "json",
        routes: routes(),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        const success = out.messages.findLast(
          (message) => message.type === "success" && message.data !== undefined,
        );
        // One entry per compute deployed, since a bare push can deploy several.
        expect(success?.data).toMatchObject({ project_ref: COMPUTE_PROJECT_REF });
        expect(success?.data?.["compute"]).toEqual([
          {
            compute_name: "api",
            runtime: "node",
            size: "2gb-1vcpu",
            exposure: "public",
            instances: 1,
            build_state: "active",
            image_version: "v1",
            url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/api`,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `image_version` is optional-but-permitted on the deploy response, so a
  // re-push of a compute that is already serving can echo the image it is
  // serving now — the previous build's. Reporting that beside `State building`
  // names an image this deploy did not produce.
  describe("does not report the previous image while a re-push is still building", () => {
    const rePush = (repoDir: string, format?: "json") =>
      setupPush({
        workdir: repoDir,
        ...(format === undefined ? {} : { format }),
        routes: routes({
          [`POST ${computeRoute("/api/deploy")}`]: {
            status: 202,
            body: {
              data: computeResource({
                name: "api",
                runtime: "node",
                buildState: "building",
                // The platform echoes the image a re-pushed compute is still serving.
                imageVersion: "v7",
              }),
            },
          },
        }),
      });

    it.effect("leaves the Image row out of the details block", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = rePush(repo.dir);

        return yield* Effect.gen(function* () {
          yield* push({ noWait: true });

          expect(out.stdoutText).toContain("Deployed Compute api");
          expect(out.stdoutText).not.toContain("v7");
          expect(out.stdoutText).not.toContain("Image");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("omits image_version from the payload a script reads", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = rePush(repo.dir, "json");

        return yield* Effect.gen(function* () {
          yield* push({ noWait: true });

          const success = out.messages.findLast(
            (message) => message.type === "success" && message.data !== undefined,
          );
          // Whole-payload rather than a missing-key assertion: beside
          // `build_state: "building"`, an `image_version` reads as this build's.
          expect(success?.data?.["compute"]).toEqual([
            {
              compute_name: "api",
              runtime: "node",
              size: "2gb-1vcpu",
              exposure: "public",
              instances: 1,
              build_state: "building",
              url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/api`,
            },
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("still reports the image once the build has settled", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          // The mirror case: blanking is tied to `building`, not to re-pushes.
          expect(out.stdoutText).toContain("v1");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  // Under `--no-wait` the payload reports the accepted deploy rather than a
  // finished one: the build has not produced an image, and saying `active`
  // would tell a script the compute is already serving.
  it.effect("reports the build as still running in json mode under --no-wait", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupPush({
        workdir: repo.dir,
        format: "json",
        routes: routes(),
      });

      return yield* Effect.gen(function* () {
        yield* push({ noWait: true });

        const success = out.messages.findLast(
          (message) => message.type === "success" && message.data !== undefined,
        );
        expect(success?.data?.["compute"]).toEqual([
          {
            compute_name: "api",
            runtime: "node",
            size: "2gb-1vcpu",
            exposure: "public",
            instances: 1,
            build_state: "building",
            url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/api`,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `--output-format json` asked for a stream of events, so progress does not
  // belong in it — unlike the "not attempted" report, which every format gets.
  it.effect("keeps per-compute progress out of json mode", () =>
    Effect.gen(function* () {
      const repo = yield* project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\n\n[compute.web]\nruntime = "node"\n`,
        "supabase/compute/web/index.js": "export default {};\n",
      });
      const { layer, out } = setupPush({
        workdir: repo.dir,
        format: "json",
        routes: {
          ...routes(),
          [`POST ${computeRoute("/web/uploads")}`]: { status: 201, body: uploadSlot },
          [`POST ${computeRoute("/web/deploy")}`]: {
            status: 202,
            body: {
              data: computeResource({ name: "web", runtime: "node", buildState: "building" }),
            },
          },
          [`GET ${computeRoute("/web")}`]: {
            status: 200,
            body: { data: computeResource({ name: "web", runtime: "node", buildState: "active" }) },
          },
        },
      });

      return yield* Effect.gen(function* () {
        yield* push({ names: [] });

        expect(out.stderrText).not.toContain("Deploying Compute");
        expect(out.stdoutText).not.toContain("Deployed 2 Compute");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `-o env` cannot express the `compute` array. Discovering that at emit time
  // meant failing with the project already changed, inviting a retry that
  // deployed all over again.
  it.effect("refuses -o env before making any request at all", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, http } = setupPush({
        workdir: repo.dir,
        routes: routes(),
        outputFlag: "env",
      });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeEnvNotSupportedError);
        expect(http.routeKeys).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The "nothing to deploy" guard counts directory entries, so without this a tree
  // of empty subdirectories packages to zero files and deploys an image with no
  // handler in it.
  it.effect("refuses a source holding only empty directories, before minting a slot", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/compute/api/nested/.keep": "" });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api", "index.js"));
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api", "nested", ".keep"));
      const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        assert.instanceOf(error, ComputeSourceMissingError);
        expect(error.suggestion).not.toContain("--force");
        expect(error.suggestion).not.toContain("compute new");
        expect(http.routeKeys).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The runtime guess is an inference about the contents of a directory, so it
  // has no business being reported for a directory that is not there.
  it.effect("does not report a guessed runtime when the source is missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/config.toml": 'project_id = "demo"\n' });
      yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api"), {
        recursive: true,
        force: true,
      });
      const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        const error = yield* push().pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeSourceMissingError);
        expect(out.stderrText).not.toContain("guessed");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `image_version` is optional in the response. Present-but-undefined made the
  // TOML encoder throw, after the upload and deploy had already completed.
  it.effect("encodes -o toml when the deployed compute has no image version", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupPush({
        workdir: repo.dir,
        outputFlag: "toml",
        routes: routes({
          [`GET ${computeRoute("/api")}`]: {
            status: 200,
            body: { data: computeResource({ name: "api", runtime: "node", buildState: "active" }) },
          },
        }),
      });

      return yield* Effect.gen(function* () {
        yield* push();

        expect(out.stdoutText).toContain("compute_name");
        expect(out.stdoutText).not.toContain("image_version");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  describe("[compute.api] main", () => {
    const withMain = (main: string, extra = "") =>
      `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nmain = "${main}"\n${extra}`;

    it.effect("sends main relative to the source directory and reports it", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withMain("./src/server.js"),
          "supabase/compute/api/src/server.js": "export default { fetch: () => new Response() };\n",
        });
        const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.main).toBe(
            "src/server.js",
          );
          expect(out.stderrText).toContain(", main src/server.js).");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    /** Routes whose settled compute echoes `main` back, as the platform does once it is set. */
    const routesWithMain = (main: string) =>
      routes({
        [`GET ${computeRoute("/api")}`]: {
          status: 200,
          body: {
            data: computeResource({
              name: "api",
              runtime: "node",
              main,
              buildState: "active",
              imageVersion: "v1",
            }),
          },
        },
      });

    it.effect("reports the settled main in the details and in json", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withMain("src/server.js"),
          "supabase/compute/api/src/server.js": "export default { fetch: () => new Response() };\n",
        });
        const text = setupPush({ workdir: repo.dir, routes: routesWithMain("src/server.js") });
        yield* push().pipe(Effect.provide(text.layer));
        expect(text.out.stdoutText).toMatch(/Main\s+src\/server\.js/u);

        const json = setupPush({
          workdir: repo.dir,
          format: "json",
          routes: routesWithMain("src/server.js"),
        });
        yield* push().pipe(Effect.provide(json.layer));
        const success = json.out.messages.findLast(
          (message) => message.type === "success" && message.data !== undefined,
        );
        expect(success?.data?.["compute"]).toEqual([
          expect.objectContaining({ main: "src/server.js" }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("keeps whitespace in main rather than trimming it to another file", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withMain(" server.js"),
          "supabase/compute/api/server.js": "export default {};\n",
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({ detail: expect.stringContaining("does not exist") });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("accepts a main reached through a symlinked directory", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project({
          "supabase/config.toml": withMain("current/server.js", 'exclude = ["current/"]\n'),
          "supabase/compute/api/v2/server.js": "export default {};\n",
        });
        yield* fs.symlink("v2", path.join(repo.dir, "supabase", "compute", "api", "current"));
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.main).toBe(
            "current/server.js",
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a main whose link target exclude leaves out, before minting a slot", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project({
          "supabase/config.toml": withMain("server.js", 'exclude = ["dist/"]\n'),
          "supabase/compute/api/dist/server.js": "export default {};\n",
        });
        yield* fs.symlink(
          "dist/server.js",
          path.join(repo.dir, "supabase", "compute", "api", "server.js"),
        );
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("not a file in the packaged upload"),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("sends no main when none is recorded", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect(
            (yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec,
          ).not.toHaveProperty("main");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses main on a compute built from its own Dockerfile", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "dockerfile"\nmain = "index.js"\n`,
          "supabase/compute/api/Dockerfile": "FROM node:24-alpine\n",
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({ suggestion: expect.stringContaining("ENTRYPOINT or CMD") });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect.each([
      "../shared/index.js",
      "/index.js",
      "src\\\\index.js",
      "src//index.js",
      "",
      "src\\u0000index.js",
    ])("refuses main = %j, which is not a path inside the source directory", (main) =>
      Effect.gen(function* () {
        const repo = yield* project({ "supabase/config.toml": withMain(main) });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("is not a path inside supabase/compute/api"),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a main that does not exist", () =>
      Effect.gen(function* () {
        const repo = yield* project({ "supabase/config.toml": withMain("server.js") });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("supabase/compute/api/server.js, which does not exist"),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a main that exclude leaves out of the upload", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withMain("dist/server.js", 'exclude = ["dist/"]\n'),
          "supabase/compute/api/dist/server.js": "export default {};\n",
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("not a file in the packaged upload"),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  describe("[compute.api] verify_jwt", () => {
    const withVerifyJwt = (value: boolean) =>
      `project_id = "demo"\n\n[compute.api]\nruntime = "functions"\nverify_jwt = ${value}\n`;

    it.effect(
      "refuses a public deploy recorded with verify_jwt = true, before minting a slot",
      () =>
        Effect.gen(function* () {
          const repo = yield* project({
            "supabase/config.toml": withVerifyJwt(true),
            "supabase/compute/api/index.ts": "export default { fetch: () => new Response() };\n",
          });
          const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

          return yield* Effect.gen(function* () {
            const error = yield* push().pipe(Effect.flip);

            expect(error).toBeInstanceOf(ComputeJwtNotEnforcedError);
            expect(error).toMatchObject({ suggestion: expect.stringContaining('"private"') });
            expect(http.requests).toHaveLength(0);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("deploys a private compute recorded with verify_jwt = true", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withVerifyJwt(true),
          "supabase/compute/api/index.ts": "export default { fetch: () => new Response() };\n",
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push({ exposure: Option.some("private") });

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.exposure).toBe(
            "private",
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("says nothing when verify_jwt = false", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": withVerifyJwt(false),
          "supabase/compute/api/index.ts": "export default { fetch: () => new Response() };\n",
        });
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          expect(out.messages.filter((message) => message.type === "warn")).toEqual([]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  describe("[compute.api] legacy_source_tree_bundling", () => {
    /** The file paths in the uploaded archive, in archive order. */
    const uploadedPaths = (requests: ReadonlyArray<{ url: string; bytes: Uint8Array }>) => {
      const upload = requests.find((request) => request.url.includes("/deploy-context/"));
      const raw = new Uint8Array(gunzipSync(upload?.bytes ?? new Uint8Array(0)));
      const decoder = new TextDecoder();
      const field = (offset: number, length: number) =>
        decoder.decode(raw.subarray(offset, offset + length)).split("\u0000")[0] ?? "";
      const paths: Array<string> = [];
      for (let offset = 0; offset + 512 <= raw.length;) {
        const name = field(offset, 100);
        if (name === "") {
          break;
        }
        const prefix = field(offset + 345, 155);
        const fullName = prefix === "" ? name : `${prefix}/${name}`;
        if (!fullName.endsWith("/")) {
          paths.push(fullName);
        }
        const size = Number.parseInt(field(offset + 124, 12), 8);
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      return paths;
    };
    const functionsConfig = (extra = "legacy_source_tree_bundling = true\n") =>
      `project_id = "demo"\n\n[compute.api]\nruntime = "functions"\n${extra}`;
    const sharedImport = {
      "supabase/compute/api/index.ts":
        'import { greet } from "../_shared/greet.ts";\nexport default { fetch: () => new Response(greet()) };\n',
      "supabase/compute/_shared/greet.ts": 'export const greet = () => "hi";\n',
      "supabase/compute/_shared/unused.ts": "export {};\n",
      "supabase/compute/api/deno.json": '{ "imports": {} }\n',
      "supabase/compute/api/deno.lock": '{ "version": "5" }\n',
      "supabase/compute/api/notes.md": "not imported\n",
    };

    it.effect("uploads the import walk from the files' common parent and sets main", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(),
          ...sharedImport,
        });
        const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          const spec = (yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec;
          expect(spec.runtime).toBe("functions");
          expect(spec.main).toBe("api/index.ts");
          expect(out.stderrText).toContain(
            "Packaged supabase/compute with legacy source-tree bundling (6 files",
          );
          expect(out.stderrText).toContain(", main api/index.ts).");
          expect(uploadedPaths(http.requests).toSorted()).toEqual([
            "_shared/greet.ts",
            "api/deno.json",
            "api/deno.lock",
            "api/index.js",
            "api/index.ts",
            "api/notes.md",
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("sends no main when the entry is index.ts at the upload root", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(""),
          "supabase/compute/api/index.ts": "export default { fetch: () => new Response() };\n",
        });
        const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push({ legacySourceTreeBundling: true });

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect(
            (yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec,
          ).not.toHaveProperty("main");
          expect(out.stderrText).toContain(
            "Packaged supabase/compute/api with legacy source-tree bundling (2 files",
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("uploads an import map the deno.json points to outside the source", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(),
          "supabase/import_map.json": '{ "imports": {} }\n',
          "supabase/compute/api/deno.json": '{ "importMap": "../../import_map.json" }\n',
          "supabase/compute/api/index.ts": "export default { fetch: () => new Response() };\n",
        });
        const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          const deploy = http.requests.find((request) => request.url.endsWith("/deploy"));
          expect((yield* decodeDeploy(deploy?.body ?? "{}")).data.attributes.spec.main).toBe(
            "compute/api/index.ts",
          );
          expect(out.stderrText).toContain(
            "Packaged supabase with legacy source-tree bundling (4 files",
          );
          expect(uploadedPaths(http.requests).toSorted()).toEqual([
            "compute/api/deno.json",
            "compute/api/index.js",
            "compute/api/index.ts",
            "import_map.json",
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses it for a runtime other than functions", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push({ legacySourceTreeBundling: true }).pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeLegacyBundlingError);
          expect(error).toMatchObject({ detail: expect.stringContaining("node runtime") });
          expect((error as InvalidComputeLegacyBundlingError).suggestion).toContain(
            "Remove --legacy-source-tree-bundling,",
          );
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("applies exclude to the source directory", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(
            'legacy_source_tree_bundling = true\nexclude = ["*.md"]\n',
          ),
          ...sharedImport,
        });
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          expect(out.stderrText).toContain(
            "Packaged supabase/compute with legacy source-tree bundling (5 files",
          );
          expect(out.stderrText).toContain("excluded 1 path");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses an index.ts that exclude leaves out, before minting a slot", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(
            'legacy_source_tree_bundling = true\nexclude = ["index.ts"]\n',
          ),
          ...sharedImport,
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeMainError);
          expect(error).toMatchObject({
            detail: expect.stringContaining(
              "supabase/compute/api/index.ts, which is not a file in the packaged upload",
            ),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("falls back to supabase/functions/import_map.json, as functions deploy does", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(),
          "supabase/functions/import_map.json":
            '{ "imports": { "shared/": "../compute/_shared/" } }\n',
          "supabase/compute/api/index.ts":
            'import { greet } from "shared/greet.ts";\nexport default { fetch: () => new Response(greet()) };\n',
          "supabase/compute/_shared/greet.ts": 'export const greet = () => "hi";\n',
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          expect(uploadedPaths(http.requests)).toEqual(
            expect.arrayContaining(["functions/import_map.json", "compute/_shared/greet.ts"]),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a missing index.ts when no main is recorded", () =>
      Effect.gen(function* () {
        const repo = yield* project({
          "supabase/config.toml": functionsConfig(),
          "supabase/compute/api/server.ts": "export default {};\n",
        });
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeLegacyBundlingError);
          expect(error).toMatchObject({ suggestion: expect.stringContaining("main") });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  describe("[compute.api] exclude", () => {
    /** A project whose compute holds a secret and a dependency tree beside its entrypoint. */
    const withExtraFiles = (configExclude: string) =>
      project({
        "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexclude = ${configExclude}\n`,
        "supabase/compute/api/.env": "SECRET=1\n",
        "supabase/compute/api/node_modules/left-pad/index.js": "module.exports = 1;\n",
      });

    it.effect("leaves the matched paths out of the uploaded context and says how many", () =>
      Effect.gen(function* () {
        const repo = yield* withExtraFiles('[".env", "node_modules"]');
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          // Only `index.js` survives, and the two excluded paths are counted where the walk
          // turned back — `node_modules/left-pad/index.js` is never reached to be counted.
          expect(out.stderrText).toContain("1 files");
          expect(out.stderrText).toContain("excluded 2 paths");
          expect(out.stdoutText).toContain("Deployed Compute api");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("says nothing about exclusions when the compute configures none", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          yield* push();

          expect(out.stderrText).toContain("Packaged");
          expect(out.stderrText).not.toContain("excluded");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // Refused where the refusal is still free: a pattern the CLI cannot read is knowable from
    // config.toml alone, so nothing should have been packaged or uploaded to find it out.
    it.effect("refuses a re-inclusion pattern before anything is uploaded", () =>
      Effect.gen(function* () {
        const repo = yield* withExtraFiles('["node_modules", "!node_modules/left-pad"]');
        const { layer, out, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeExcludeError);
          expect(http.requests).toHaveLength(0);
          expect(out.stderrText).not.toContain("Packaged");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // An over-broad pattern leaves the same empty archive an empty directory would, and the
    // recovery is the opposite one — narrow the patterns, not write more code.
    it.effect("names the patterns when they match every file in the source", () =>
      Effect.gen(function* () {
        const repo = yield* withExtraFiles('["*"]');
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeSourceMissingError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("[compute.api] exclude"),
            suggestion: expect.stringContaining("Narrow [compute.api] exclude"),
          });
          // Nothing was uploaded, so the failure costs no remote state.
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // Configured patterns that matched nothing must not be blamed for an empty archive: the
    // tree packages to zero files on its own, and the exclusion message would send the user
    // to edit a line that is doing its job.
    it.effect("blames empty directories, not the patterns, when nothing was excluded", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* withExtraFiles('["nothing-matches-this"]');
        for (const stale of [".env", "index.js"]) {
          yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api", stale));
        }
        yield* fs.remove(path.join(repo.dir, "supabase", "compute", "api", "node_modules"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(repo.dir, "supabase", "compute", "api", "nested"));
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeSourceMissingError);
          expect(error).toMatchObject({
            detail: expect.stringContaining("only empty directories"),
            suggestion: expect.stringContaining("Add your compute's code"),
          });
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // A pattern the config schema accepts but no reader can act on: the loader lets it
    // through as a list of strings, so this is `push`'s refusal, not a config-load failure.
    it.effect("refuses a malformed pattern", () =>
      Effect.gen(function* () {
        const repo = yield* withExtraFiles('["src/[oops"]');
        const { layer, http } = setupPush({ workdir: repo.dir, routes: routes() });

        return yield* Effect.gen(function* () {
          const error = yield* push().pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeExcludeError);
          expect(http.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  // A malformed config.toml must fail inside the finalizers, or the run skips the
  // telemetry flush every invocation is supposed to perform.
  it.effect("flushes telemetry when the project config cannot be loaded", () =>
    Effect.gen(function* () {
      const repo = yield* project({ "supabase/config.toml": "project_id = [unclosed\n" });
      const { layer, telemetry } = setupPush({ workdir: repo.dir, routes: routes() });

      return yield* Effect.gen(function* () {
        yield* push().pipe(Effect.flip);

        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

describeHostedConsent("compute push", {
  command: computePushCommand,
  setup: (workdir) =>
    seedLinkedComputeProject(workdir, {
      "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\n`,
      "supabase/compute/api/index.js": "export default {};\n",
    }),
  invoke: ({ workdir }) => {
    const { http } = setupCompute({ workdir, routes: routes() });
    return {
      run: push().pipe(Effect.provide(Layer.mergeAll(http.layer, configValuesLayer()))),
      mutations: () => http.requests.filter((request) => request.method !== "GET").length,
    };
  },
});

describeComputeTargetSelection("compute push", {
  operands: ["api"],
  files: {
    "supabase/config.toml": `project_id = "demo"\n\n[compute.api]\nruntime = "node"\nsize = "2gb"\n`,
    "supabase/compute/api/index.js": "export default {};\n",
  },
  activeFlags: { "no-wait": true },
  routes: (ref) =>
    Object.fromEntries(
      Object.entries(routes()).map(([route, handler]) => [
        route.replace(COMPUTE_PROJECT_REF, ref),
        handler,
      ]),
    ),
  run: (selection) => push({ ...selection, noWait: true }),
});
