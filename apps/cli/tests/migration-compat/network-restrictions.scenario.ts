import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const path = `/v1/projects/${ref}/network-restrictions`;
const ranges = { dbAllowedCidrs: ["1.2.3.0/24"], dbAllowedCidrsV6: ["2001:db8::/64"] };
export const networkRestrictions: Scenario = {
  name: "network-restrictions",
  argv: ["network-restrictions"],
  cases: (["get", "replace", "append"] as const).flatMap((mode) =>
    (["json", "stream-json", "text"] as const).flatMap((format): ScenarioCase[] => {
      const get = mode === "get";
      const append = mode === "append";
      const route = get ? `GET ${path}` : append ? `PATCH ${path}` : `POST ${path}/apply`;
      const validation: ScenarioCase[] =
        append || format === "text"
          ? []
          : ["gate-closed", "unsupported-format", "both-invalid"].map((variant) => ({
              name: `${mode}/${format}/${variant}`,
              format,
              exitCode: 1,
              routes: {},
              args: [
                get ? "get" : "update",
                `--remote=${ref}`,
                "--output-format",
                format,
                ...(variant === "unsupported-format" ? ["--experimental"] : []),
                ...(variant === "gate-closed" ? [] : ["-o", "table"]),
              ],
            }));
      const variants =
        format === "text"
          ? ["ok", "slow-denied", ...(append ? ["empty-timestamp-yaml"] : [])]
          : [
              "ok",
              "denied",
              "mixed-denied",
              "pretty",
              "json",
              "yaml",
              "toml",
              "env",
              ...(append ? ["empty-timestamp", "empty-both-timestamps", "empty-applied-at"] : []),
            ];
      return [
        ...validation,
        ...variants.map((variant): ScenarioCase => {
          const denied = variant.endsWith("denied");
          const emptyTimestamp = variant.startsWith("empty-");
          const legacy =
            variant === "mixed-denied" || variant === "empty-timestamp-yaml"
              ? "yaml"
              : variant === "ok" || emptyTimestamp || denied
                ? undefined
                : variant;
          return {
            name: `${mode}/${format}/${variant}`,
            format: legacy && legacy !== "pretty" && !denied ? "text" : format,
            args: [
              get ? "get" : "update",
              "--experimental",
              "--yes",
              `--remote=${ref}`,
              ...(format === "text" ? [] : ["--output-format", format]),
              ...(get ? [] : ["--db-allow-cidr", "1.2.3.0/24,2001:db8::/64"]),
              ...(append ? ["--append"] : []),
              ...(legacy ? ["-o", legacy] : []),
            ],
            exitCode: denied ? 1 : 0,
            routes: {
              [route]: {
                required: true,
                expectedRequestBody: get ? undefined : append ? { add: ranges } : ranges,
                status: denied ? 403 : mode === "replace" ? 201 : 200,
                ...(variant === "slow-denied"
                  ? {
                      streamBody: () =>
                        new ReadableStream<Uint8Array>({
                          async start(controller) {
                            const encoder = new TextEncoder();
                            controller.enqueue(encoder.encode('{"message":'));
                            await Bun.sleep(600);
                            controller.enqueue(encoder.encode('"Forbidden"}'));
                            controller.close();
                          },
                        }),
                    }
                  : {}),
                body: denied
                  ? { message: "Forbidden" }
                  : {
                      ...(emptyTimestamp && variant !== "empty-applied-at"
                        ? { updated_at: "2026-01-01T00:00:00Z" }
                        : {}),
                      ...(variant === "empty-applied-at" || variant === "empty-both-timestamps"
                        ? { applied_at: "2026-01-02T00:00:00Z" }
                        : {}),
                      config: emptyTimestamp
                        ? { dbAllowedCidrs: [] }
                        : append
                          ? {
                              dbAllowedCidrs: [
                                { type: "v4", address: "1.2.3.0/24" },
                                { type: "v6", address: "2001:db8::/64" },
                              ],
                            }
                          : ranges,
                      entitlement: "allowed",
                      status: "applied",
                    },
              },
              [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
            },
          };
        }),
      ];
    }),
  ),
};
