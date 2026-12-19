import { describe, expect, it } from "vitest";

import { dashboardLink } from "./dashboard-link.ts";

describe("dashboardLink", () => {
  it("appends the route to the production dashboard URL", () => {
    expect(dashboardLink("https://supabase.com/dashboard", "project/abc/functions")).toBe(
      "https://supabase.com/dashboard/project/abc/functions",
    );
  });

  it("appends the route to a host with no path", () => {
    expect(dashboardLink("http://localhost:8082", "project/abc")).toBe(
      "http://localhost:8082/project/abc",
    );
  });

  it("does not double the slash after a trailing slash", () => {
    expect(dashboardLink("https://example.com/dash/", "/project/abc")).toBe(
      "https://example.com/dash/project/abc",
    );
  });

  it("keeps a query and fragment after the route", () => {
    expect(dashboardLink("https://example.com/dash?org=x#top", "project/abc")).toBe(
      "https://example.com/dash/project/abc?org=x#top",
    );
  });

  it("drops a username and password from the URL", () => {
    expect(dashboardLink("https://user:secret@example.com/dash", "project/abc")).toBe(
      "https://example.com/dash/project/abc",
    );
  });
});
