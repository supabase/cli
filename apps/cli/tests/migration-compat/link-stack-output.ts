import { findNodeAtLocation, parseTree } from "jsonc-parser";
import type { MachineFormat } from "./machine-output.ts";

const bundledTag = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const bundledWarning =
  /^([a-z]+): .*; using the bundled (.*?)(?=$|\. supabase link or supabase stack update retries\.$)/;
const placeholder = "<bundled>";

// Compare raw captures without pinning the bundled fallback tags. Keep all other bytes,
// including service order and resolution, and check each warning against its own lock row.
export function normalizeLinkStackOutput(format: MachineFormat, stdout: string, stderr: string) {
  const lines = format === "stream-json" ? stdout.split("\n") : [stdout];
  const tags = new Map<string, string>();
  const results = lines.map((line) => {
    const root = parseTree(line);
    if (!root) return line;
    if (format === "stream-json" && findNodeAtLocation(root, ["type"])?.value !== "result") {
      return line;
    }
    const lockPath = format === "stream-json" ? ["data", "lock", "services"] : ["lock", "services"];
    const services = findNodeAtLocation(root, lockPath);
    if (services?.type !== "array") return line;
    let normalized = line;
    for (const row of [...(services.children ?? [])].reverse()) {
      const resolution = findNodeAtLocation(row, ["resolution"])?.value;
      if (resolution !== "unpublished" && resolution !== "unobserved") continue;
      const service = findNodeAtLocation(row, ["service"])?.value;
      const locked = findNodeAtLocation(row, ["locked"]);
      if (
        typeof service !== "string" ||
        typeof locked?.value !== "string" ||
        !bundledTag.test(locked.value) ||
        tags.has(service)
      ) {
        throw new Error("Expected a unique bundled lock tag per fallback service");
      }
      tags.set(service, locked.value);
      normalized =
        normalized.slice(0, locked.offset) +
        JSON.stringify(placeholder) +
        normalized.slice(locked.offset + locked.length);
    }
    return normalized;
  });

  const normalizeWarning = (message: string) => {
    const match = bundledWarning.exec(message);
    if (!match) return message;
    const [prefix, service, tag] = match;
    if (service === undefined || tag === undefined || tags.get(service) !== tag) {
      throw new Error(`Bundled warning does not match the lock: ${message}`);
    }
    return prefix.slice(0, -tag.length) + placeholder + message.slice(prefix.length);
  };

  return {
    stdout: results
      .map((line) => {
        if (format !== "stream-json") return line;
        const root = parseTree(line);
        if (
          !root ||
          findNodeAtLocation(root, ["type"])?.value !== "log" ||
          findNodeAtLocation(root, ["level"])?.value !== "warn"
        ) {
          return line;
        }
        const message = findNodeAtLocation(root, ["message"]);
        if (typeof message?.value !== "string") return line;
        const normalized = normalizeWarning(message.value);
        if (normalized === message.value) return line;
        return (
          line.slice(0, message.offset) +
          JSON.stringify(normalized) +
          line.slice(message.offset + message.length)
        );
      })
      .join("\n"),
    stderr: stderr.split("\n").map(normalizeWarning).join("\n"),
  };
}
