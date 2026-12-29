import { describe, expect, it } from "vitest";

import {
  BUILTIN_PROFILE_NAMES,
  DEFAULT_PROFILE,
  dashboardUrl,
  isBuiltinProfileName,
  poolerHost,
  projectHost,
} from "./profile.ts";

describe("projectHost", () => {
  it("maps built-in profile names to the project_host", () => {
    expect(projectHost("supabase")).toBe("supabase.co");
    expect(projectHost("supabase-staging")).toBe("supabase.red");
    expect(projectHost("supabase-local")).toBe("supabase.red");
    expect(projectHost("snap")).toBe("snapcloud.dev");
  });

  it("falls back to supabase.co for unknown / YAML-mode profiles", () => {
    expect(projectHost("custom-profile")).toBe("supabase.co");
  });
});

describe("poolerHost", () => {
  it("maps built-in profile names to the pooler_host", () => {
    expect(poolerHost("supabase")).toBe("supabase.com");
    expect(poolerHost("supabase-staging")).toBe("supabase.green");
    expect(poolerHost("snap")).toBe("snapcloud.co");
  });

  it("returns an empty pooler_host for supabase-local (no domain assertion)", () => {
    expect(poolerHost("supabase-local")).toBe("");
  });

  it("falls back to supabase.com for unknown / YAML-mode profiles", () => {
    expect(poolerHost("custom-profile")).toBe("supabase.com");
  });
});

describe("dashboardUrl", () => {
  it("maps built-in profile names to the dashboard_url", () => {
    expect(dashboardUrl("supabase")).toBe("https://supabase.com/dashboard");
    expect(dashboardUrl("supabase-staging")).toBe("https://supabase.green/dashboard");
    expect(dashboardUrl("supabase-local")).toBe("http://localhost:8082");
  });

  it("falls back to the production dashboard for unknown profiles", () => {
    expect(dashboardUrl("custom-profile")).toBe("https://supabase.com/dashboard");
  });
});

describe("isBuiltinProfileName", () => {
  it("accepts every built-in name", () => {
    for (const name of BUILTIN_PROFILE_NAMES) expect(isBuiltinProfileName(name)).toBe(true);
    expect(isBuiltinProfileName(DEFAULT_PROFILE)).toBe(true);
  });

  it("rejects names every object inherits", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(isBuiltinProfileName(name)).toBe(false);
    }
  });

  it("falls back to the default profile's endpoints for an inherited name", () => {
    expect(projectHost("constructor")).toBe("supabase.co");
    expect(dashboardUrl("toString")).toBe("https://supabase.com/dashboard");
  });
});
