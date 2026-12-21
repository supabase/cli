import { expect, it } from "vitest";
import { normalizeLinkStackOutput } from "./link-stack-output.ts";

const warning = (tag: string) =>
  `rest: the hosted version could not be read (no API key to probe with); using the bundled ${tag}. supabase link or supabase stack update retries.`;
const row = { service: "rest", hosted: null, locked: "v16.7-r0", resolution: "unobserved" };
const result = (service = row) => ({
  message: "Leave unrelated v16.7-r0 intact",
  lock: { services: [service] },
});
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

for (const format of ["json", "stream-json"] as const) {
  const normalize = (service = row, warningTag = service.locked) => {
    const data = result(service);
    return format === "json"
      ? normalizeLinkStackOutput(format, line(data), `${warning(warningTag)}\n`)
      : normalizeLinkStackOutput(
          format,
          line({ type: "log", level: "warn", message: warning(warningTag) }) +
            line({ type: "result", data }),
          "",
        );
  };

  it(`${format} ignores only coordinated bundled tag changes`, () => {
    const original = normalize();
    expect(normalize({ ...row, locked: "v17.0-r1" })).toEqual(original);
    expect(original.stdout).toContain('"locked":"<bundled>"');
    expect(original.stdout).toContain('"service":"rest"');
    expect(original.stdout).toContain('"resolution":"unobserved"');
    expect(original.stdout).toContain("Leave unrelated v16.7-r0 intact");
    expect(normalize({ ...row, resolution: "unpublished" })).not.toEqual(original);
    expect(() => normalize(row, "v17.0-r1")).toThrow("Bundled warning does not match the lock");
    expect(() => normalize(row, "<bundled>")).toThrow("Bundled warning does not match the lock");
    expect(() => normalize({ ...row, service: "auth" })).toThrow(
      "Bundled warning does not match the lock",
    );
  });
}

it("preserves hosted and non-fallback versions, even if they equal the bundled tag", () => {
  const observed = {
    service: "auth",
    hosted: row.locked,
    locked: row.locked,
    resolution: "matched",
  };
  const stdout = line({ lock: { services: [row, observed] } });
  expect(normalizeLinkStackOutput("json", stdout, "").stdout).toBe(
    line({ lock: { services: [{ ...row, locked: "<bundled>" }, observed] } }),
  );
});
