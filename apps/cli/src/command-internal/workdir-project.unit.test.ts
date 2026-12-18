import { describe, expect, it } from "vitest";

import { describeConfigParseError, missingProjectConfigMessage } from "./workdir-project.ts";

describe("missingProjectConfigMessage", () => {
  it("points at `supabase init` for a defaulted workdir", () => {
    expect(missingProjectConfigMessage({ workdir: "/repo/sub", explicitWorkdir: false })).toBe(
      "failed to read supabase/config.toml, config.json or config.jsonc in /repo/sub or any parent directory: file not found. Run `supabase init` to create one.",
    );
  });

  it("names the resolved path and never suggests `supabase init` for an explicit workdir", () => {
    const message = missingProjectConfigMessage({
      workdir: "/repo/sub",
      explicitWorkdir: true,
    });
    expect(message).toContain("/repo/sub");
    expect(message).toContain("--workdir/SUPABASE_WORKDIR");
    expect(message).not.toContain("supabase init");
  });

  it("sanitizes control characters out of an explicit workdir before interpolating it", () => {
    const message = missingProjectConfigMessage({
      workdir: "/repo/subevil",
      explicitWorkdir: true,
    });
    expect(message).not.toContain("");
  });
});

describe("describeConfigParseError", () => {
  it("names the failed file by its absolute path", () => {
    expect(
      describeConfigParseError({
        path: "/repo/supabase/config.toml",
        cause: new Error("unexpected end of input"),
      }),
    ).toBe("failed to parse /repo/supabase/config.toml: unexpected end of input");
  });

  it("escapes control characters in the path", () => {
    expect(
      describeConfigParseError({
        path: "/repo\u001b[31m/supabase/config.toml",
        cause: new Error("bad"),
      }),
    ).toBe("failed to parse /repo\\u001b[31m/supabase/config.toml: bad");
  });
});
