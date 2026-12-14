import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { withConfigEnv } from "../../tests/helpers/command-mocks.ts";

import {
  CLI_PROJECT_LABEL,
  cliProjectFilterValue,
  localDbNetworkAlias,
  serviceContainerIds,
  localNetworkId,
} from "./docker-ids.ts";
import { sanitizeProjectId } from "../shared/config/project-id.ts";
import { resolveDockerNetworkMode } from "../shared/functions/functions-docker.ts";
import { supabaseEnvStringWithProjectFallback } from "./supabase-env.ts";

describe("serviceContainerIds", () => {
  it("returns the 13 service container ids in order", () => {
    expect(serviceContainerIds("my-app")).toEqual([
      "supabase_kong_my-app",
      "supabase_auth_my-app",
      "supabase_inbucket_my-app",
      "supabase_realtime_my-app",
      "supabase_rest_my-app",
      "supabase_storage_my-app",
      "supabase_imgproxy_my-app",
      "supabase_pg_meta_my-app",
      "supabase_studio_my-app",
      "supabase_edge_runtime_my-app",
      "supabase_analytics_my-app",
      "supabase_vector_my-app",
      "supabase_pooler_my-app",
    ]);
  });

  it("sanitizes the project id the same way as localDbContainerId", () => {
    const ids = serviceContainerIds("My App!!");
    expect(ids[0]).toBe("supabase_kong_My_App_");
  });
});

describe("localDbNetworkAlias", () => {
  it("maps _ and . to - and keeps case and a trailing -", () => {
    expect([localDbNetworkAlias("my_app.v2"), localDbNetworkAlias("My App!")]).toEqual([
      "db-my-app-v2",
      "db-My-App-",
    ]);
  });
});

describe("cliProjectFilterValue", () => {
  it("returns the bare label when the project id is empty (the --all path)", () => {
    expect(cliProjectFilterValue("")).toBe(CLI_PROJECT_LABEL);
  });

  it("returns label=projectId when a project id is given", () => {
    expect(cliProjectFilterValue("my-app")).toBe(`${CLI_PROJECT_LABEL}=my-app`);
  });

  it("must be sanitized by the caller for the label to match what start wrote", () => {
    const dirty = "My App!!";
    expect(cliProjectFilterValue(dirty)).toBe(`${CLI_PROJECT_LABEL}=My App!!`);
    expect(cliProjectFilterValue(sanitizeProjectId(dirty))).toBe(`${CLI_PROJECT_LABEL}=My_App_`);
  });
});

describe("resolveDockerNetworkMode composed with supabaseEnvStringWithProjectFallback (start/db start call shape)", () => {
  const KEY = "SUPABASE_NETWORK_ID";

  function resolve(
    flagValue: string | undefined,
    projectEnv: Record<string, string>,
    shell?: string,
  ) {
    return Effect.runSync(
      withConfigEnv(
        shell === undefined ? {} : { [KEY]: shell },
        Effect.map(supabaseEnvStringWithProjectFallback(KEY, projectEnv), (envNetworkId) =>
          resolveDockerNetworkMode({ explicit: flagValue, envNetworkId, projectId: "my-app" }),
        ),
      ),
    );
  }

  it("prefers an explicit --network-id flag over everything else", () => {
    expect(resolve("flag-network", { [KEY]: "toml-network" }, "env-network")).toBe("flag-network");
  });

  it("falls back to SUPABASE_NETWORK_ID (shell) when the flag is absent", () => {
    expect(resolve(undefined, {}, "shell-network")).toBe("shell-network");
  });

  it("falls back to SUPABASE_NETWORK_ID (project .env) when both the flag and shell are absent", () => {
    expect(resolve(undefined, { [KEY]: "project-network" })).toBe("project-network");
  });

  it("prefers the shell value over the project .env value", () => {
    expect(resolve(undefined, { [KEY]: "project-network" }, "shell-network")).toBe("shell-network");
  });

  it("falls back to the generated network name when the flag and env are all absent/empty", () => {
    expect(resolve(undefined, {})).toBe(localNetworkId("my-app"));
    expect(resolve("", {})).toBe(localNetworkId("my-app"));
  });

  it("an explicit-but-empty --network-id= skips the env var entirely", () => {
    expect(resolve("", { [KEY]: "project-network" }, "env-network")).toBe(localNetworkId("my-app"));
  });

  it("treats an empty shell value as present (blocks the project value) and falls to generated", () => {
    expect(resolve(undefined, { [KEY]: "project-network" }, "")).toBe(localNetworkId("my-app"));
  });
});

describe("sanitizeProjectId", () => {
  it("replaces invalid character runs with a single underscore", () => {
    expect(sanitizeProjectId("My App!!")).toBe("My_App_");
  });

  it("strips leading underscore/dot/dash runs", () => {
    expect(sanitizeProjectId("...hidden-app")).toBe("hidden-app");
  });

  it("caps the result at 40 characters", () => {
    const long = "a".repeat(50);
    expect(sanitizeProjectId(long)).toBe("a".repeat(40));
  });

  it("leaves an already-clean id unchanged", () => {
    expect(sanitizeProjectId("my-app_123")).toBe("my-app_123");
  });
});
