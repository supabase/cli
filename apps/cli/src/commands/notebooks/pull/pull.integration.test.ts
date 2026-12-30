import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Schema } from "effect";
import { useTempWorkdir } from "../../../../tests/helpers/command-mocks.ts";
import {
  NOTEBOOKS_PROJECT_REF,
  notebookListPage,
  notebookResource,
  notebooksProject,
  notebooksRoute,
  setupNotebooks,
} from "../../../../tests/helpers/notebooks.ts";
import {
  assertBlockDrift,
  assertPermissionDrift,
} from "../../../../tests/helpers/permission-drift.ts";
import { projectResponse } from "../../../../tests/helpers/permission-real-layers.ts";
import { NotebookIdError, NotebookNameConflictError } from "../notebooks.errors.ts";
import { notebooksList } from "../notebooks.shared.ts";
import {
  decodeNotebookResult,
  notebooksPullHandler as notebooksPull,
} from "../../../../tests/helpers/notebooks-execution.ts";
import type { NotebooksPullFlags } from "./pull.command.ts";

const SALES_ID = "44444444-4444-4444-8444-444444444444";
const ERRORS_ID = "55555555-5555-4555-8555-555555555555";

function flags(overrides: Partial<NotebooksPullFlags> = {}): NotebooksPullFlags {
  return {
    notebookId: Option.none(),
    remote: Option.none(),
    projectRef: Option.none(),
    ...overrides,
  };
}

const temp = useTempWorkdir("supabase-notebooks-pull-");

const jsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

function project() {
  return notebooksProject(temp.current);
}

describe("notebooks pull", () => {
  it.effect("writes missing project notebooks without replacing local notebooks", () => {
    const localSales = '{"content":{"cells":[{"type":"markdown","text":"# Local"}]}}';
    const repo = project();
    const { layer, http, out } = setupNotebooks({
      workdir: repo.dir,
      routes: {
        [`GET ${notebooksRoute()}`]: {
          status: 200,
          body: notebookListPage({
            notebooks: [
              { id: SALES_ID, name: "sales-dashboard" },
              { id: ERRORS_ID, name: "error-rates" },
            ],
          }),
        },
        [`GET ${notebooksRoute(`/${ERRORS_ID}`)}`]: {
          status: 200,
          body: {
            data: notebookResource({
              id: ERRORS_ID,
              name: "error-rates",
              cells: [{ id: "cell-1", type: "database", sql: "select 1", row_limit: 100 }],
            }),
          },
        },
      },
    });

    return Effect.gen(function* () {
      yield* repo.write("sales-dashboard", localSales);
      yield* notebooksPull(flags());

      expect(yield* repo.read("sales-dashboard")).toBe(localSales);
      // A newly downloaded file is the notebook's attributes minus its name and
      // the server-owned `schema_version`.
      expect(yield* repo.read("error-rates")).toBe(
        '{\n  "favorite": false,\n  "content": {\n    "cells": [\n      {\n        "id": "cell-1",\n        "type": "database",\n        "sql": "select 1",\n        "row_limit": 100\n      }\n    ]\n  }\n}\n',
      );
      expect(http.routeKeys).toEqual([
        `GET ${notebooksRoute()}`,
        `GET ${notebooksRoute(`/${ERRORS_ID}`)}`,
      ]);
      expect(out.stdoutText).toContain("Pulled 1 notebook(s)");
      expect(out.stdoutText).toContain("Kept 1 existing local notebook(s) unchanged.");
      assertPermissionDrift({ command: "notebooks pull", requests: http.driftRequests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("replaces a single local notebook by id without listing or reconciling", () => {
    const repo = project();
    const { layer, http } = setupNotebooks({
      workdir: repo.dir,
      routes: {
        [`GET ${notebooksRoute(`/${SALES_ID}`)}`]: {
          status: 200,
          body: { data: notebookResource({ id: SALES_ID, name: "sales-dashboard" }) },
        },
      },
    });

    return Effect.gen(function* () {
      yield* repo.write(
        "sales-dashboard",
        '{"content":{"cells":[{"type":"markdown","text":"# Local"}]}}',
      );
      yield* repo.write("leftover", '{"content":{"cells":[]}}');
      yield* notebooksPull(flags({ notebookId: Option.some(SALES_ID) }));

      expect(yield* jsonValue(yield* repo.read("sales-dashboard"))).toEqual({
        favorite: false,
        content: { cells: [{ id: "cell-1", type: "markdown", text: "# Hello" }] },
      });
      expect(yield* repo.exists("leftover")).toBe(true);
      expect(http.routeKeys).toEqual([`GET ${notebooksRoute(`/${SALES_ID}`)}`]);
      assertPermissionDrift({ command: "notebooks pull", requests: http.driftRequests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a non-UUID notebook id before calling the API", () => {
    const repo = project();
    const { layer, http } = setupNotebooks({ workdir: repo.dir });

    return Effect.gen(function* () {
      const error = yield* notebooksPull(flags({ notebookId: Option.some("nope") })).pipe(
        Effect.flip,
      );

      expect(error).toBeInstanceOf(NotebookIdError);
      expect(http.requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("deletes the local notebooks the project does not have when asked to", () => {
    const repo = project();
    const { layer, out } = setupNotebooks({
      workdir: repo.dir,
      promptSelectResponses: ["delete"],
      routes: {
        [`GET ${notebooksRoute()}`]: { status: 200, body: notebookListPage({ notebooks: [] }) },
      },
    });

    return Effect.gen(function* () {
      yield* repo.write("gone", '{"content":{"cells":[]}}');
      yield* notebooksPull(flags());

      expect(yield* repo.exists("gone")).toBe(false);
      expect(out.stderrText).toContain("1 local notebook(s) are not in the project:");
      expect(out.stderrText).toContain(" • gone");
      expect(out.promptSelectCalls.map((call) => call.message)).toEqual([
        "What should happen to them?",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("creates the local notebooks in the project instead when asked to", () => {
    const repo = project();
    const { layer, http } = setupNotebooks({
      workdir: repo.dir,
      promptSelectResponses: ["copy"],
      routes: {
        [`GET ${notebooksRoute()}`]: { status: 200, body: notebookListPage({ notebooks: [] }) },
        [`POST ${notebooksRoute()}`]: {
          status: 201,
          body: { data: notebookResource({ id: SALES_ID, name: "new-one" }) },
        },
      },
    });

    return Effect.gen(function* () {
      yield* repo.write("new-one", '{"content":{"cells":[{"type":"markdown","text":"# New"}]}}');
      yield* notebooksPull(flags());

      expect(yield* repo.exists("new-one")).toBe(true);
      const created = http.requests.find((request) => request.method === "POST");
      // The name goes up from the file name, and the cells go up as written.
      expect(yield* jsonValue(created?.body ?? "{}")).toEqual({
        data: {
          type: "notebook",
          attributes: {
            name: "new-one",
            content: { cells: [{ type: "markdown", text: "# New" }] },
          },
        },
      });
      expect(http.routeKeys).toEqual([`GET ${notebooksRoute()}`, `POST ${notebooksRoute()}`]);
      assertPermissionDrift({ command: "notebooks pull", requests: http.driftRequests });
    }).pipe(Effect.provide(layer));
  });

  // Both other answers delete something, so an unattended run reports the
  // divergence and resolves nothing.
  it.effect("leaves both sides alone when there is nobody to ask", () => {
    const repo = project();
    const { layer, out, http } = setupNotebooks({
      workdir: repo.dir,
      format: "json",
      routes: {
        [`GET ${notebooksRoute()}`]: { status: 200, body: notebookListPage({ notebooks: [] }) },
      },
    });

    return Effect.gen(function* () {
      yield* repo.write("gone", '{"content":{"cells":[]}}');
      yield* notebooksPull(flags());

      expect(yield* repo.exists("gone")).toBe(true);
      expect(http.routeKeys).toEqual([`GET ${notebooksRoute()}`]);
      assertPermissionDrift({ command: "notebooks pull", requests: http.driftRequests });
      expect(out.promptSelectCalls).toHaveLength(0);
      expect(yield* decodeNotebookResult(out.stdoutText)).toMatchObject({
        pulled: [],
        deleted_locally: [],
        created: [],
        message: "",
      });
    }).pipe(Effect.provide(layer));
  });

  // `page[after]` has to reach the wire as its own query parameter, or the
  // second page is the first one again and the walk never ends.
  it.effect("follows the cursor the list route hands back", () => {
    const repo = project();
    const { layer, http } = setupNotebooks({
      workdir: repo.dir,
      routes: {
        [`GET ${notebooksRoute()}`]: [
          {
            status: 200,
            body: notebookListPage({
              notebooks: [{ id: SALES_ID, name: "sales-dashboard" }],
              next: `${notebooksRoute()}?page[size]=100&page[after]=cursor-1`,
            }),
          },
          {
            status: 200,
            body: notebookListPage({ notebooks: [{ id: ERRORS_ID, name: "error-rates" }] }),
          },
        ],
        [`GET ${notebooksRoute(`/${SALES_ID}`)}`]: {
          status: 200,
          body: { data: notebookResource({ id: SALES_ID, name: "sales-dashboard" }) },
        },
        [`GET ${notebooksRoute(`/${ERRORS_ID}`)}`]: {
          status: 200,
          body: { data: notebookResource({ id: ERRORS_ID, name: "error-rates" }) },
        },
      },
    });

    return Effect.gen(function* () {
      yield* notebooksPull(flags());

      expect(yield* repo.exists("sales-dashboard")).toBe(true);
      expect(yield* repo.exists("error-rates")).toBe(true);
      const listCalls = http.requests.filter(
        (request) => new URL(request.url).pathname === notebooksRoute(),
      );
      expect(listCalls).toHaveLength(2);
      // `page` is a `style: deepObject` parameter, so it has to arrive expanded
      // rather than as one JSON blob.
      expect(listCalls[0]?.query.get("page[size]")).toBe("100");
      expect(listCalls[0]?.query.get("page[after]")).toBeNull();
      expect(listCalls[1]?.query.get("page[after]")).toBe("cursor-1");
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks the project, pulls its notebooks and records the linked project", () => {
    const repo = project();
    const { layer, http, out } = setupNotebooks({
      workdir: repo.dir,
      realLayers: true,
      promptSelectResponses: [NOTEBOOKS_PROJECT_REF],
      routes: {
        "GET /v1/projects": { status: 200, body: [projectResponse(NOTEBOOKS_PROJECT_REF)] },
        [`GET /v1/projects/${NOTEBOOKS_PROJECT_REF}`]: {
          status: 200,
          body: projectResponse(NOTEBOOKS_PROJECT_REF),
        },
        [`GET ${notebooksRoute()}`]: {
          status: 200,
          body: notebookListPage({ notebooks: [{ id: SALES_ID, name: "sales-dashboard" }] }),
        },
        [`GET ${notebooksRoute(`/${SALES_ID}`)}`]: {
          status: 200,
          body: { data: notebookResource({ id: SALES_ID, name: "sales-dashboard" }) },
        },
      },
    });

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* notebooksPull(flags());

      expect(http.routeKeys).toEqual([
        "GET /v1/projects",
        `GET ${notebooksRoute()}`,
        `GET ${notebooksRoute(`/${SALES_ID}`)}`,
        `GET /v1/projects/${NOTEBOOKS_PROJECT_REF}`,
      ]);
      expect(out.promptSelectCalls).toHaveLength(1);
      expect(yield* repo.exists("sales-dashboard")).toBe(true);
      expect(out.stdoutText).toContain("Pulled 1 notebook(s)");
      expect(yield* fs.exists(`${repo.dir}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({ command: "notebooks pull", requests: http.driftRequests });
      assertBlockDrift(notebooksList, {
        requests: http.driftRequests.filter(
          (request) => new URL(request.url).pathname === notebooksRoute(),
        ),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("skips a notebook whose name cannot be a file name", () => {
    const repo = project();
    const { layer, out } = setupNotebooks({
      workdir: repo.dir,
      routes: {
        [`GET ${notebooksRoute()}`]: {
          status: 200,
          body: notebookListPage({ notebooks: [{ id: SALES_ID, name: "reports/weekly" }] }),
        },
      },
    });

    return Effect.gen(function* () {
      yield* notebooksPull(flags());

      expect(out.stderrText).toContain("Skipped 1 notebook(s)");
      // Nothing was read, so nothing could have been written outside the dir.
      expect(out.stdoutText).toContain("No notebooks to pull.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses duplicate remote names before writing either notebook", () => {
    const repo = project();
    const { layer, http } = setupNotebooks({
      workdir: repo.dir,
      routes: {
        [`GET ${notebooksRoute()}`]: {
          status: 200,
          body: notebookListPage({
            notebooks: [
              { id: SALES_ID, name: "sales-dashboard" },
              { id: ERRORS_ID, name: "sales-dashboard" },
            ],
          }),
        },
      },
    });

    return Effect.gen(function* () {
      const error = yield* notebooksPull(flags()).pipe(Effect.flip);

      expect(error).toBeInstanceOf(NotebookNameConflictError);
      expect(yield* repo.exists("sales-dashboard")).toBe(false);
      expect(http.routeKeys).toEqual([`GET ${notebooksRoute()}`]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits the machine payload without text output", () => {
    const repo = project();
    const { layer, out } = setupNotebooks({
      workdir: repo.dir,
      outputFlag: "json",
      routes: {
        [`GET ${notebooksRoute()}`]: { status: 200, body: notebookListPage({ notebooks: [] }) },
      },
    });

    return Effect.gen(function* () {
      yield* notebooksPull(flags());

      expect(yield* jsonValue(out.stdoutText)).toEqual(
        expect.objectContaining({ pulled: [], preserved_locally: [], skipped: 0 }),
      );
    }).pipe(Effect.provide(layer));
  });
});
