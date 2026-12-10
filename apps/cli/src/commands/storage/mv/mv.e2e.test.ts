import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runSupabase } from "../../../../tests/helpers/cli.ts";
import { useTempWorkdir } from "../../../../tests/helpers/command-mocks.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const tmp = useTempWorkdir("storage-mv-partial-");

it("keeps a completed move and reports one failure when the next object cannot move", async () => {
  const objects = new Set(["src/a", "src/b"]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      if (!isObject(body)) return new Response(null, { status: 400 });
      if (
        request.method === "POST" &&
        path === "/storage/v1/object/list/bucket" &&
        body.prefix === "src/"
      ) {
        return Response.json([...objects].map((key) => ({ name: key.slice(4), id: key })));
      }
      if (
        request.method === "POST" &&
        path === "/storage/v1/object/move" &&
        body.bucketId === "bucket" &&
        typeof body.sourceKey === "string" &&
        typeof body.destinationKey === "string"
      ) {
        if (body.sourceKey === "src/b")
          return Response.json({ error: "second move refused" }, { status: 400 });
        if (!objects.delete(body.sourceKey))
          return Response.json({ error: "not_found" }, { status: 404 });
        objects.add(body.destinationKey);
        return Response.json({ message: "moved" });
      }
      return Response.json({ error: "unexpected request" }, { status: 400 });
    },
  });
  try {
    await mkdir(join(tmp.current, "supabase"));
    await writeFile(join(tmp.current, "supabase/config.toml"), 'project_id = "fixture"\n');
    const { stdout, stderr, exitCode } = await runSupabase(
      [
        "--experimental",
        "--output-format",
        "stream-json",
        "storage",
        "mv",
        "--local",
        "-r",
        "ss:///bucket/src",
        "ss:///bucket/dst",
      ],
      {
        cwd: tmp.current,
        env: { SUPABASE_API_EXTERNAL_URL: server.url.origin, DO_NOT_TRACK: "1" },
      },
    );
    expect([...objects].sort()).toEqual(["dst/a", "src/b"]);
    expect(stderr).toContain("Moving object: /bucket/src/a => /bucket/dst/a\n");
    expect(exitCode).toBe(1);
    expect(
      stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ message: expect.stringContaining("second move refused") }),
      }),
    ]);
  } finally {
    await server.stop(true);
  }
});
