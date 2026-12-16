import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";

import {
  describeLinkedTarget,
  linkedAlternativeHint,
  renderBranchTarget,
  renderDbUrlTarget,
  renderLocalTarget,
  targetIsBranchAttribute,
} from "./target-identity.ts";

const REF = "abcdefghijklmnopqrst";
const OTHER_REF = "qrstuvwxyzabcdefghij";

describe("renderLocalTarget", () => {
  it("renders the host and port", () => {
    expect(renderLocalTarget("127.0.0.1", 54322)).toEqual({
      text: "local stack (127.0.0.1:54322)",
      view: { name: "Local stack", id: "127.0.0.1:54322" },
      json: { kind: "local", host: "127.0.0.1", port: 54322 },
    });
  });

  it("brackets an IPv6 host", () => {
    expect(renderLocalTarget("::1", 54322).text).toBe("local stack ([::1]:54322)");
  });
});

describe("renderDbUrlTarget", () => {
  it("names the host without credentials", () => {
    expect(renderDbUrlTarget("db.example.com", 5432)).toEqual({
      text: "custom Postgres (db.example.com:5432)",
      view: { name: "Custom Postgres", id: "db.example.com:5432" },
      json: { kind: "db-url", host: "db.example.com", port: 5432 },
    });
  });
});

describe("describeLinkedTarget", () => {
  it("is production when the cache names the resolved ref", () => {
    const target = describeLinkedTarget({
      ref: REF,
      cache: Option.some({ ref: REF, name: "alpha" }),
    });
    expect(target).toEqual({
      text: `project alpha (${REF}) · production`,
      view: { name: "alpha", id: REF, production: true },
      json: { kind: "linked", project_ref: REF, project_name: "alpha", environment: "production" },
    });
  });

  it("omits the name when the cache has none", () => {
    const target = describeLinkedTarget({ ref: REF, cache: Option.some({ ref: REF }) });
    expect(target.text).toBe(`project ${REF} · production`);
    expect(target.json).toEqual({ kind: "linked", project_ref: REF, environment: "production" });
  });

  it("never claims a branch for a ref the cache does not name", () => {
    const target = describeLinkedTarget({
      ref: OTHER_REF,
      cache: Option.some({ ref: REF, name: "alpha" }),
    });
    expect(target).toEqual({
      text: `project ${OTHER_REF}`,
      view: { id: OTHER_REF },
      json: { kind: "linked", project_ref: OTHER_REF, environment: "unverified" },
    });
  });

  it("is just the ref without a cache", () => {
    const target = describeLinkedTarget({ ref: REF, cache: Option.none() });
    expect(target.text).toBe(`project ${REF}`);
  });

  it("says a ref that differs from the linked project is not the linked project", () => {
    const target = describeLinkedTarget({
      ref: OTHER_REF,
      cache: Option.some({ ref: REF, name: "alpha" }),
      linkedRef: Option.some(REF),
    });
    expect(target.text).toBe(`project ${OTHER_REF} (not the linked project)`);
    expect(target.json).toEqual({
      kind: "linked",
      project_ref: OTHER_REF,
      environment: "unverified",
    });
  });

  it("does not flag the linked ref itself", () => {
    const target = describeLinkedTarget({
      ref: REF,
      cache: Option.none(),
      linkedRef: Option.some(REF),
    });
    expect(target.text).toBe(`project ${REF}`);
  });

  it("does not flag a ref when nothing is linked", () => {
    const target = describeLinkedTarget({
      ref: REF,
      cache: Option.none(),
      linkedRef: Option.none(),
    });
    expect(target.text).toBe(`project ${REF}`);
  });

  it("shows the project name the picker gave", () => {
    const target = describeLinkedTarget({
      ref: OTHER_REF,
      cache: Option.none(),
      name: "beta",
      linkedRef: Option.some(REF),
    });
    expect(target).toEqual({
      text: `project beta (${OTHER_REF}) (not the linked project)`,
      view: { name: "beta", id: OTHER_REF, note: "not the linked project" },
      json: {
        kind: "linked",
        project_ref: OTHER_REF,
        project_name: "beta",
        environment: "unverified",
      },
    });
  });

  it("strips control characters and newlines from a cached project name", () => {
    const target = describeLinkedTarget({
      ref: REF,
      cache: Option.some({ ref: REF, name: "alpha\nTarget: forged\u001b[31m" }),
    });
    expect(target.text).not.toContain("\n");
    expect(target.text).not.toContain("\u001b");
  });
});

describe("linkedAlternativeHint", () => {
  it("names the cached project when the cache matches the linked ref", () => {
    expect(
      linkedAlternativeHint({ ref: REF, cache: Option.some({ ref: REF, name: "alpha" }) }),
    ).toBe(`default; pass --remote for alpha (${REF})`);
  });

  it("falls back to the ref when the cache is absent or names another project", () => {
    const expected = `default; pass --remote for ${REF}`;
    expect(linkedAlternativeHint({ ref: REF, cache: Option.none() })).toBe(expected);
    expect(
      linkedAlternativeHint({ ref: REF, cache: Option.some({ ref: OTHER_REF, name: "beta" }) }),
    ).toBe(expected);
  });
});

describe("renderBranchTarget", () => {
  it("names the parent, branch and resolved ref for a name lookup", () => {
    const target = renderBranchTarget({
      branch: Option.some("feature-x"),
      ref: OTHER_REF,
      parentRef: Option.some(REF),
    });
    expect(target).toEqual({
      text: `project ${REF} · branch feature-x (${OTHER_REF})`,
      view: { id: REF, branch: "feature-x", preview: true },
      json: {
        kind: "linked",
        project_ref: OTHER_REF,
        environment: "branch",
        parent_project_ref: REF,
      },
    });
  });

  it("shows only the resolved ref for a UUID lookup", () => {
    const target = renderBranchTarget({
      branch: Option.none(),
      ref: OTHER_REF,
      parentRef: Option.none(),
    });
    expect(target).toEqual({
      text: `branch ${OTHER_REF}`,
      view: { id: OTHER_REF, branch: OTHER_REF, preview: true },
      json: { kind: "linked", project_ref: OTHER_REF, environment: "branch" },
    });
  });

  it("names the parent project when its name is known", () => {
    const target = renderBranchTarget({
      branch: Option.some("feature-x"),
      ref: OTHER_REF,
      parentRef: Option.some(REF),
      parentName: "alpha",
    });
    expect(target.text).toBe(`project alpha (${REF}) · branch feature-x (${OTHER_REF})`);
  });

  it("renders the default branch as the production project", () => {
    const target = renderBranchTarget({
      branch: Option.some("main"),
      ref: REF,
      parentRef: Option.some(REF),
      parentName: "alpha",
      isDefault: true,
    });
    expect(target).toEqual({
      text: `project alpha (${REF}) · production`,
      view: { name: "alpha", id: REF, production: true },
      json: { kind: "linked", project_ref: REF, project_name: "alpha", environment: "production" },
    });
  });

  it("renders an unnamed default branch by its ref", () => {
    const target = renderBranchTarget({
      branch: Option.some("main"),
      ref: REF,
      parentRef: Option.some(REF),
      isDefault: true,
    });
    expect(target.text).toBe(`project ${REF} · production`);
    expect(target.json).toEqual({ kind: "linked", project_ref: REF, environment: "production" });
  });
});

describe("targetIsBranchAttribute", () => {
  it("is false for a target with no branch", () => {
    expect(targetIsBranchAttribute({})).toEqual({ "config.target_is_branch": false });
  });

  it("is false for the default branch, which is the production project", () => {
    expect(targetIsBranchAttribute({ branch: "main", isDefault: true })).toEqual({
      "config.target_is_branch": false,
    });
  });

  it("is true for any other branch", () => {
    expect(targetIsBranchAttribute({ branch: "feature-x", isDefault: false })).toEqual({
      "config.target_is_branch": true,
    });
  });

  it("is omitted for a branch UUID whose default-ness is unknown", () => {
    expect(targetIsBranchAttribute({ branch: "11111111-2222-4333-8444-555555555555" })).toEqual({});
  });
});
