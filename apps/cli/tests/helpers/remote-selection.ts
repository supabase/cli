import { Effect } from "effect";

import { stripAnsi } from "./ansi.ts";
import { VALID_REF, jsonResponse, mockCommandPlatformApi } from "./command-mocks.ts";
import type { mockOutput } from "./mocks.ts";

export const BRANCH_PROJECT_REF = "branchprojectrefabcd";

const BRANCH_ROW_DEFAULTS = {
  id: "11111111-2222-4333-8444-555555555555",
  project_ref: BRANCH_PROJECT_REF,
  parent_project_ref: VALID_REF,
  region: "us-east-1",
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: true,
};

type BranchRow = typeof BRANCH_ROW_DEFAULTS & { readonly name: string };

/** A branch of the project {@link VALID_REF} whose own project is {@link BRANCH_PROJECT_REF}. */
export const branchRow = (
  name: string,
  overrides: Partial<typeof BRANCH_ROW_DEFAULTS> = {},
): BranchRow => ({ ...BRANCH_ROW_DEFAULTS, name, ...overrides });

/** A platform API that only answers the linked project's branch list, with one branch `name`. */
export const branchListApi = (name = "feature-x") =>
  mockCommandPlatformApi({
    handler: (request) =>
      Effect.succeed(
        request.url.endsWith(`/v1/projects/${VALID_REF}/branches`)
          ? jsonResponse(request, 200, [branchRow(name)])
          : jsonResponse(request, 404, { message: `unexpected request ${request.url}` }),
      ),
  });

/** The text of every warning the run printed on stderr, without the `Warning: ` prefix. */
export const warningsOf = (out: Pick<ReturnType<typeof mockOutput>, "stderrText">) =>
  stripAnsi(out.stderrText)
    .split("\n")
    .filter((line) => line.startsWith("Warning: "))
    .map((line) => line.slice("Warning: ".length));
