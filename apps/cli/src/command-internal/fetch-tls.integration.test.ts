// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.make requires a native server factory.
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Config, Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { collectText } from "./container-cli.ts";

const fetchTlsUrl = pathToFileURL(fileURLToPath(new URL("./fetch-tls.ts", import.meta.url))).href;
const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
// `bun --bun` prepends a `node` shim that runs Bun; drop it so the child is the real Node.
const realNodePath = Effect.gen(function* () {
  const path = yield* Config.String("PATH");
  return path
    .split(":")
    .filter((entry) => !entry.includes("bun-node"))
    .join(":");
});

const NodeFetchResult = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.optionalKey(Schema.String),
    failed: Schema.optionalKey(Schema.Literal(true)),
    resolved: Schema.Array(Schema.String),
  }),
);

// Node's fetch honours an undici `dispatcher`; Bun substitutes its own `undici` and ignores it, so the
// pinner runs in a Node child process.
const nodeScript = `
import { Config, Effect, Schema } from "effect";
import { createAddressPinner } from ${JSON.stringify(fetchTlsUrl)};

const [url, mode] = process.argv.slice(1);
const resolved = [];
const pin = createAddressPinner((host) => {
  resolved.push(host);
  return mode === "fail" ? Effect.fail(new Error("cannot resolve " + host)) : Effect.succeed(["127.0.0.1"]);
});
try {
  const response = await fetch(url, pin(new URL(url).hostname, "127.0.0.1"));
  console.log(JSON.stringify({ body: await response.text(), resolved }));
} catch {
  console.log(JSON.stringify({ failed: true, resolved }));
}
`;

const serve = (
  respond: (request: HttpServerRequest.HttpServerRequest) => HttpServerResponse.HttpServerResponse,
) =>
  Effect.gen(function* () {
    const server = yield* NodeHttpServer.make(() => createServer(), {
      port: 0,
      host: "127.0.0.1",
    });
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return respond(request);
      }),
    );
    if (server.address._tag === "UnixPathAddress")
      return yield* Effect.die("expected a TCP address");
    return server.address.port;
  });

const fetchOnNode = (url: string, mode: "resolve" | "fail") =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make("node", ["--input-type=module", "-e", nodeScript, url, mode], {
          cwd: packageRoot,
          env: { PATH: yield* realNodePath },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [
          handle.exitCode.pipe(Effect.map(Number)),
          collectText(handle.stdout),
          collectText(handle.stderr),
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) return yield* Effect.die(`node exited with ${exitCode}: ${stderr}`);
      return yield* Schema.decodeEffect(NodeFetchResult)(stdout);
    }),
  );

const redirectTo = (location: string) =>
  HttpServerResponse.empty({ status: 302, headers: { location } });

describe.skipIf(process.platform === "win32")("createAddressPinner on Node's fetch", () => {
  it.live(
    "resolves a redirect host through the configured resolver and dials the pinned IP for the original host",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hostsSeenByTarget: Array<string> = [];
          const targetPort = yield* serve((request) => {
            hostsSeenByTarget.push(request.headers["host"] ?? "");
            return HttpServerResponse.text("redirected");
          });
          const originPort = yield* serve(() => redirectTo(`http://other.test:${targetPort}/`));

          const result = yield* fetchOnNode(`http://origin.test:${originPort}/`, "resolve");

          expect(result).toEqual({ body: "redirected", resolved: ["other.test"] });
          expect(hostsSeenByTarget).toEqual([`other.test:${targetPort}`]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails a redirect to a host the resolver cannot resolve instead of dialing the pinned IP",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let targetRequests = 0;
          const targetPort = yield* serve(() => {
            targetRequests += 1;
            return HttpServerResponse.text("unexpected");
          });
          const originPort = yield* serve(() => redirectTo(`http://other.test:${targetPort}/`));

          const result = yield* fetchOnNode(`http://origin.test:${originPort}/`, "fail");

          expect(result).toEqual({ failed: true, resolved: ["other.test"] });
          expect(targetRequests).toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
