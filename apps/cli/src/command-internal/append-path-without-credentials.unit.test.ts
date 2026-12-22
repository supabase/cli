import { describe, expect, it } from "vitest";

import { appendPathWithoutCredentials } from "./append-path-without-credentials.ts";

describe("appendPathWithoutCredentials", () => {
  it("appends the path to the production dashboard URL", () => {
    expect(
      appendPathWithoutCredentials("https://supabase.com/dashboard", "project/abc/functions"),
    ).toBe("https://supabase.com/dashboard/project/abc/functions");
  });

  it("appends the path to a host with no path", () => {
    expect(appendPathWithoutCredentials("http://localhost:8082", "project/abc")).toBe(
      "http://localhost:8082/project/abc",
    );
  });

  it("does not double the slash after a trailing slash", () => {
    expect(appendPathWithoutCredentials("https://example.com/dash/", "/project/abc")).toBe(
      "https://example.com/dash/project/abc",
    );
  });

  it("keeps a query and fragment after the path", () => {
    expect(appendPathWithoutCredentials("https://example.com/dash?org=x#top", "project/abc")).toBe(
      "https://example.com/dash/project/abc?org=x#top",
    );
  });

  it("drops a username and password from the URL", () => {
    expect(
      appendPathWithoutCredentials("https://user:secret@example.com/dash", "project/abc"),
    ).toBe("https://example.com/dash/project/abc");
  });

  it("adds search params to the query", () => {
    expect(
      appendPathWithoutCredentials("https://example.com/dash?org=x", "cli/login", {
        session_id: "a b",
        token_name: "t",
      }),
    ).toBe("https://example.com/dash/cli/login?org=x&session_id=a+b&token_name=t");
  });

  it("replaces a base query value with the same name", () => {
    expect(
      appendPathWithoutCredentials("https://example.com/dash?session_id=old&org=x", "cli/login", {
        session_id: "new",
      }),
    ).toBe("https://example.com/dash/cli/login?org=x&session_id=new");
  });

  it("keeps the original text of other base query entries", () => {
    expect(
      appendPathWithoutCredentials(
        "https://example.com/dash?label=hello%20world&flag",
        "cli/login",
        {
          session_id: "s",
        },
      ),
    ).toBe("https://example.com/dash/cli/login?label=hello%20world&flag&session_id=s");
  });

  it("joins a base that is not a URL as plain text", () => {
    expect(appendPathWithoutCredentials("not a url/", "cli/login", { session_id: "s" })).toBe(
      "not a url/cli/login?session_id=s",
    );
  });
});
