import { describe, expect, it } from "vitest";

import { parseIsoTimestampNs } from "./traces.time.ts";

describe("parseIsoTimestampNs", () => {
  it("parses a millisecond-precision timestamp exactly", () => {
    expect(parseIsoTimestampNs("2026-01-01T00:00:00.123Z")).toBe(
      BigInt(Date.parse("2026-01-01T00:00:00.123Z")) * 1_000_000n,
    );
  });

  it("preserves sub-millisecond fractional seconds that Date.parse would truncate", () => {
    const wholeSecondNs = BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1_000_000n;
    expect(parseIsoTimestampNs("2026-01-01T00:00:00.123456789Z")).toBe(
      wholeSecondNs + 123_456_789n,
    );
  });

  it("pads a short fractional-second component to nanoseconds", () => {
    const wholeSecondNs = BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1_000_000n;
    expect(parseIsoTimestampNs("2026-01-01T00:00:00.5Z")).toBe(wholeSecondNs + 500_000_000n);
  });

  it("treats no fractional seconds as zero nanoseconds into the second", () => {
    const wholeSecondNs = BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1_000_000n;
    expect(parseIsoTimestampNs("2026-01-01T00:00:00Z")).toBe(wholeSecondNs);
  });

  it("orders two sub-millisecond-apart timestamps correctly", () => {
    const a = parseIsoTimestampNs("2026-01-01T00:00:00.000000100Z")!;
    const b = parseIsoTimestampNs("2026-01-01T00:00:00.000000900Z")!;
    expect(a < b).toBe(true);
    expect(b - a).toBe(800n);
  });

  it("falls back to millisecond precision for a non-Z-suffixed timestamp", () => {
    expect(parseIsoTimestampNs("2026-01-01T00:00:00.123+00:00")).toBe(
      BigInt(Date.parse("2026-01-01T00:00:00.123+00:00")) * 1_000_000n,
    );
  });

  it("returns undefined for an unparseable string", () => {
    expect(parseIsoTimestampNs("not-a-timestamp")).toBeUndefined();
  });
});
