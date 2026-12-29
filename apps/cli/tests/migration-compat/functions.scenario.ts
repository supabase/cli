import type { Scenario } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const formats = ["json", "stream-json"] as const;

const functionsPath = `/v1/projects/${ref}/functions`;
const project = { [`GET /v1/projects/${ref}`]: { status: 404, body: {} } };

const hello = {
  id: "12345678-1234-4123-8123-123456789abc",
  slug: "hello",
  name: "hello",
  status: "ACTIVE",
  version: 2,
  created_at: 1687423025152,
  updated_at: 1687423025152,
  verify_jwt: true,
};
export const functionsDeploy = {
  name: "functions-deploy",
  argv: [
    "functions",
    "deploy",
    `--remote=${ref}`,
    "--use-api",
    "--yes",
    "--output-format",
    "<format>",
  ],
  cases: formats.flatMap((format) =>
    ["success", "upload-failure", "prune-failure"].map((outcome) => ({
      name: `${format}/${outcome}`,
      format,
      args: outcome === "prune-failure" ? ["--prune"] : ["hello"],
      exitCode: outcome === "success" ? 0 : 1,
      files: {
        "supabase/config.toml": 'project_id = "fixture"\n',
        "supabase/functions/hello/index.ts": "Deno.serve(() => new Response())\n",
        "supabase/functions/hello/deno.json": '{"imports":{}}\n',
      },
      routes: {
        ...project,
        [`GET ${functionsPath}`]: {
          required: true,
          body:
            outcome === "prune-failure" ? [{ ...hello, slug: "obsolete", name: "obsolete" }] : [],
        },
        [`POST ${functionsPath}/deploy?slug=hello`]: {
          required: true,
          status: outcome === "upload-failure" ? 409 : 201,
          body: outcome === "upload-failure" ? { message: "upload rejected" } : hello,
        },
        ...(outcome === "prune-failure"
          ? {
              [`DELETE ${functionsPath}/obsolete`]: {
                required: true,
                status: 403,
                body: { message: "prune rejected" },
              },
            }
          : {}),
      },
    })),
  ),
} satisfies Scenario;

export const functionsDownload = {
  name: "functions-download",
  argv: ["functions", "download", `--remote=${ref}`, "--output-format", "<format>"],
  cases: formats.flatMap((format) => [
    {
      name: `${format}/named`,
      format,
      args: ["hello", "--use-api"],
      exitCode: 0,
      routes: {
        ...project,
        [`GET ${functionsPath}/hello/body`]: {
          required: true,
          body: null,
          multipart: () => {
            const data = new FormData();
            data.set("metadata", JSON.stringify({ deno2_entrypoint_path: "source/index.ts" }));
            data.set("file", new Blob(["Deno.serve(() => new Response())\n"]), "source/index.ts");
            return data;
          },
        },
      },
    },
    ...[200, 403].map((status) => ({
      name: `${format}/list-${status}`,
      format,
      args: status === 200 ? [] : ["--use-api"],
      exitCode: status === 200 ? 0 : 1,
      routes: {
        ...project,
        [`GET ${functionsPath}`]: {
          required: true,
          status,
          body: status === 200 ? [] : { message: "fixture failure" },
        },
      },
    })),
  ]),
} satisfies Scenario;

export const functionsNew = {
  name: "functions-new",
  argv: ["functions", "new", "--output-format", "<format>"],
  cases: formats.flatMap((format) => [
    {
      name: `${format}/success`,
      format,
      args: ["hello"],
      exitCode: 0,
      routes: {},
      normalizeStdout: (stdout, _workdir, path) => {
        const record = JSON.parse(stdout);
        const result = format === "json" ? record : record.data;
        const expected = path.join("supabase", "functions", "hello");
        if (result.path !== expected)
          throw new Error(`Expected function path ${expected}, got ${result.path}`);
        result.path = "supabase/functions/hello";
        return `${JSON.stringify(record)}\n`;
      },
    },
    { name: `${format}/invalid`, format, args: ["bad/name"], exitCode: 1, routes: {} },
  ]),
} satisfies Scenario;

export const functionsDownloadRemoved = {
  name: "functions-download-removed",
  argv: ["functions", "download", "--output-format", "<format>"],
  cases: formats.flatMap((format) => [
    {
      name: `${format}/named`,
      format,
      args: ["hello", "--legacy-bundle"],
      exitCode: 1,
      routes: {},
    },
    { name: `${format}/all`, format, args: ["--legacy-bundle=false"], exitCode: 1, routes: {} },
  ]),
} satisfies Scenario;

export const functionsDelete = {
  name: "functions-delete",
  argv: ["functions", "delete", "hello", `--remote=${ref}`, "--yes", "--output-format", "<format>"],
  cases: formats.flatMap((format) =>
    [200, 404, 500].map((status) => ({
      name: `${format}/${status}`,
      format,
      exitCode: status === 200 ? 0 : 1,
      routes: {
        [`GET /v1/projects/${ref}`]: { status: 404, body: {} },
        [`DELETE /v1/projects/${ref}/functions/hello`]: {
          status,
          body: status === 200 ? {} : { message: "fixture failure" },
          required: true,
        },
      },
    })),
  ),
} satisfies Scenario;
