import type { Scenario, ScenarioCase } from "./scenario.ts";

interface Operation {
  name: string;
  args: string[];
  route: string;
  response: unknown;
}

const operations: Operation[] = [
  {
    name: "ls",
    args: ["ls"],
    route: "GET /storage/v1/bucket",
    response: [{ name: "bucket", id: "bucket" }],
  },
  {
    name: "upload",
    args: ["cp", "input.txt", "ss:///bucket/key"],
    route: "POST /storage/v1/object/bucket/key",
    response: {},
  },
  {
    name: "download",
    args: ["cp", "ss:///bucket/key", "output.txt"],
    route: "GET /storage/v1/object/bucket/key",
    response: "data",
  },
  {
    name: "mv",
    args: ["mv", "ss:///bucket/key", "ss:///bucket/new"],
    route: "POST /storage/v1/object/move",
    response: { message: "moved" },
  },
  {
    name: "rm",
    args: ["rm", "ss:///bucket/key"],
    route: "DELETE /storage/v1/object/bucket",
    response: [{ name: "key" }],
  },
];

export const storage: Scenario = {
  name: "storage",
  argv: ["--experimental", "--yes", "--output-format", "<format>", "storage"],
  cases: [
    ...operations.flatMap(({ name, args, route, response }) =>
      (["json", "stream-json"] as const).flatMap((format) =>
        [200, 400].map((status): ScenarioCase => ({
          name: `${name}/${format}/${status}`,
          format,
          args: [...args, "--local"],
          localStorage: true,
          files: {
            "supabase/config.toml": 'project_id = "storage-fixture"\n',
            "input.txt": "data",
          },
          exitCode: status === 200 ? 0 : 1,
          routes: {
            [route]: {
              status,
              required: true,
              body: status === 200 ? response : { error: "fixture" },
            },
          },
          normalizeStdout: (stdout, workdir, path) =>
            stdout
              .replaceAll(JSON.stringify(path.join(workdir, "input.txt")), '"<workdir>/input.txt"')
              .replaceAll(
                JSON.stringify(path.join(workdir, "output.txt")),
                '"<workdir>/output.txt"',
              ),
        })),
      ),
    ),
    ...(["json", "stream-json"] as const).map((format): ScenarioCase => ({
      name: `recursive-mv/${format}`,
      format,
      args: ["mv", "-r", "ss:///bucket/dir", "ss:///bucket/new", "--local"],
      localStorage: true,
      files: { "supabase/config.toml": 'project_id = "storage-fixture"\n' },
      exitCode: 0,
      routes: {
        "POST /storage/v1/object/move": {
          required: true,
          status: 404,
          body: { error: "not_found" },
          nextResponse: { status: 200, body: { message: "moved" } },
        },
        "POST /storage/v1/object/list/bucket": {
          required: true,
          body: [{ name: "key", id: "id" }],
        },
      },
    })),
  ],
};
