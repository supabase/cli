const ISO_UTC_WITH_FRACTION = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

/**
 * Parses an ISO 8601 UTC timestamp (as the trace API returns for `start_time`) to nanoseconds
 * since the Unix epoch, preserving any fractional-second digits beyond the millisecond that
 * `Date.parse` truncates — `duration_ns` is nanosecond-granular, so losing that precision on the
 * matching start time would make cross-span ordering and offsets less exact than the source data.
 * Falls back to `Date.parse` (millisecond precision) for a timestamp outside the common `...Z`
 * shape; returns `undefined` for a string that doesn't parse at all.
 */
export function parseIsoTimestampNs(iso: string): bigint | undefined {
  const match = ISO_UTC_WITH_FRACTION.exec(iso);
  if (match === null) {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1_000_000n;
  }
  const [, wholeSeconds, fraction] = match;
  const wholeMs = Date.parse(`${wholeSeconds}Z`);
  if (Number.isNaN(wholeMs)) return undefined;
  const fractionNanos = (fraction ?? "").padEnd(9, "0").slice(0, 9);
  return BigInt(wholeMs) * 1_000_000n + BigInt(fractionNanos);
}
