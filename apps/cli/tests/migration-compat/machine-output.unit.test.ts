import { expect, it } from "@effect/vitest";
import { normalizePgPort } from "./machine-output.ts";

const port = 43210;
const target = '{"port" : 43210, "kind":"db-url", "host":"127.0.0.1"}';
const normalized = target.replace(": 43210", ": 0");

it("changes only the loopback target port and preserves all other JSON bytes", () => {
  const prefix = `{\n  "rows":[{"target":${target}}],\n  "target":`;
  expect(normalizePgPort("json", `${prefix}${target}\n}\n`, port)).toBe(
    `${prefix}${normalized}\n}\n`,
  );
});

it("handles stream result and error envelopes without rewriting unrelated targets or ports", () => {
  const events = (value: string) =>
    [
      `{"data":{"target":${value}},"type":"result"}`,
      `{"target":${value},"type":"error"}`,
      `{"target":${target.replace("127.0.0.1", "other.invalid")},"type":"error"}`,
      `{"target":${target.replace("43210", "5432")},"type":"error"}`,
      "",
    ].join("\n");
  expect(normalizePgPort("stream-json", events(target), port)).toBe(events(normalized));
});
