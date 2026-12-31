import { Effect, Layer, Option } from "effect";
import { CommandExecutor, commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";

import { jsonResponse } from "../../../tests/helpers/command-mocks.ts";
import { describeHostedTargetSelection } from "../../../tests/helpers/hosted-target-selection.ts";
import { branchRow } from "../../../tests/helpers/remote-selection.ts";
import { runBranchesCreate as branchesCreate } from "./create/create.test-helper.ts";
import { runBranchesDelete } from "./delete/delete.test-helper.ts";
import { runBranchesDisable as branchesDisable } from "./disable/disable.test-helper.ts";
import { branchesGet } from "./get/get.handler.ts";
import { branchesListDelivery } from "./list/list.command.ts";
import { runBranchesPause } from "./pause/pause.test-helper.ts";
import { runBranchesUnpause } from "./unpause/unpause.test-helper.ts";
import { runBranchesUpdate } from "./update/update.test-helper.ts";

const BRANCH_UUID = "11111111-1111-4111-8111-111111111111";
const BRANCH_PROJECT_REF = "cccccccccccccccccccc";

const featBranch = (projectRef: string) =>
  branchRow("feat-x", {
    id: BRANCH_UUID,
    project_ref: projectRef,
    parent_project_ref: "bbbbbbbbbbbbbbbbbbbb",
  });

const BRANCH_CONFIG = {
  ref: BRANCH_UUID,
  region: "us-east-1",
  postgres_version: "15",
  postgres_engine: "15",
  release_channel: "ga",
  status: "ACTIVE_HEALTHY",
  db_host: "h",
  db_port: 5432,
};

/** A parent project with one branch, `feat-x`, whose project ref is `lookupRef`. */
const respondWithBranch = (lookupRef: string) => (request: Parameters<typeof jsonResponse>[0]) => {
  const { pathname } = new URL(request.url);
  const reply = (status: number, body: unknown) =>
    Effect.succeed(jsonResponse(request, status, body));
  if (request.method === "GET" && /^\/v1\/projects\/[a-z]{20}\/branches\/feat-x$/.test(pathname)) {
    return reply(200, featBranch(lookupRef));
  }
  if (request.method === "GET" && /^\/v1\/projects\/[a-z]{20}\/branches$/.test(pathname)) {
    return reply(200, [featBranch(lookupRef)]);
  }
  if (request.method === "POST" && /^\/v1\/projects\/[a-z]{20}\/branches$/.test(pathname)) {
    return reply(201, featBranch(lookupRef));
  }
  if (request.method === "GET" && pathname.startsWith("/v1/branches/")) {
    return reply(200, BRANCH_CONFIG);
  }
  if (request.method === "DELETE" && pathname.startsWith("/v1/branches/")) {
    return reply(200, { message: "ok" });
  }
  if (request.method === "PATCH" && pathname.startsWith("/v1/branches/")) {
    return reply(200, featBranch(BRANCH_PROJECT_REF));
  }
  return reply(200, null);
};

describeHostedTargetSelection("branches list", {
  mode: "parent",
  respond: respondWithBranch(BRANCH_PROJECT_REF),
  run: (flags) =>
    CommandExecutor.use((executor) => executor.run(branchesListDelivery, flags, Layer.empty)).pipe(
      Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "list"])]),
    ),
});

describeHostedTargetSelection("branches create", {
  mode: "parent",
  operands: ["feat-x"],
  respond: respondWithBranch(BRANCH_PROJECT_REF),
  run: (flags) =>
    branchesCreate({
      ...flags,
      name: Option.some("feat-x"),
      region: Option.none(),
      size: Option.none(),
      persistent: Option.none(),
      withData: Option.none(),
      notifyUrl: Option.none(),
      gitBranch: Option.none(),
    }),
});

describeHostedTargetSelection("branches get", {
  mode: "parent",
  operands: ["feat-x"],
  respond: respondWithBranch(BRANCH_UUID),
  activeFlags: { reveal: false },
  run: (flags) => branchesGet({ ...flags, name: Option.some("feat-x"), reveal: false }),
});

describeHostedTargetSelection("branches update", {
  mode: "parent",
  operands: ["feat-x", "--persistent"],
  respond: respondWithBranch(BRANCH_UUID),
  run: (flags) =>
    runBranchesUpdate({
      ...flags,
      branchId: Option.some("feat-x"),
      name: Option.none(),
      gitBranch: Option.none(),
      persistent: Option.some(true),
      status: Option.none(),
      notifyUrl: Option.none(),
    }),
});

describeHostedTargetSelection("branches delete", {
  mode: "parent",
  operands: ["feat-x"],
  respond: respondWithBranch(BRANCH_UUID),
  run: (flags) => runBranchesDelete({ ...flags, name: Option.some("feat-x") }),
});

describeHostedTargetSelection("branches pause", {
  mode: "parent",
  operands: ["feat-x"],
  respond: respondWithBranch(BRANCH_PROJECT_REF),
  run: (flags) => runBranchesPause({ ...flags, name: Option.some("feat-x") }),
});

describeHostedTargetSelection("branches unpause", {
  mode: "parent",
  operands: ["feat-x"],
  respond: respondWithBranch(BRANCH_PROJECT_REF),
  run: (flags) => runBranchesUnpause({ ...flags, name: Option.some("feat-x") }),
});

describeHostedTargetSelection("branches disable", {
  mode: "parent",
  respond: respondWithBranch(BRANCH_PROJECT_REF),
  run: (flags) => branchesDisable(flags),
});
