import { readFileSync } from "node:fs";

import { analyzeCommits } from "../../apps/cli/scripts/analyze-commits-title.js";
import {
  type GitRunner,
  MAX_PUSH_ATTEMPTS,
  RELEASE_BOT_LOGIN,
  SYNC_PAIRS,
  githubGraphql,
  githubRequest,
  gitOrThrow,
  makeGit,
  pushMergedTarget,
  requireEnv,
} from "./promotion-shared.ts";

/** Mirrors the contexts the develop ruleset requires. */
export const REQUIRED_CHECKS = [
  "Check code quality",
  "Run unit and integration tests",
  "Run end-to-end tests",
  "Lint Pull Request",
] as const;

export const RELEASE_MAJOR_LABEL = "release-major";

export type PromotionKind = "deploy" | "cut" | "sync";

export interface Promotion {
  kind: PromotionKind;
  source: string;
  target: string;
}

export interface PullRequestAuthor {
  login: string;
  type: string;
}

export interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  user: PullRequestAuthor;
  head: { sha: string; ref: string };
  base: { ref: string };
  labels: { name: string }[];
}

export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

const GITHUB_ACTIONS_APP_ID = 15368;

const CHECK_ROLLUP_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    databaseId
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    checkSuite {
                      app { databaseId }
                      matchingPullRequests(first: 20) { nodes { number repository { nameWithOwner } } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export interface RollupContext {
  __typename: string;
  databaseId?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: {
    app: { databaseId: number } | null;
    matchingPullRequests: { nodes: { number: number; repository: { nameWithOwner: string } }[] };
  } | null;
}

interface RollupPage {
  repository: {
    pullRequest: {
      commits: {
        nodes: {
          commit: {
            oid: string;
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                nodes: RollupContext[];
              };
            } | null;
          };
        }[];
      };
    } | null;
  } | null;
}

export type GraphqlQuery = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

/** Keeps GitHub Actions check runs whose suite is attached to this repository's pull request, since fork pull requests can share a number. */
export function actionsCheckRuns(
  contexts: RollupContext[],
  repository: string,
  pullRequestNumber: number,
): CheckRun[] {
  return contexts.flatMap((context) => {
    const { checkSuite } = context;
    if (
      context.__typename !== "CheckRun" ||
      context.databaseId === undefined ||
      context.name === undefined ||
      checkSuite?.app?.databaseId !== GITHUB_ACTIONS_APP_ID ||
      !checkSuite.matchingPullRequests.nodes.some(
        (node) => node.number === pullRequestNumber && node.repository.nameWithOwner === repository,
      )
    ) {
      return [];
    }
    return [
      {
        id: context.databaseId,
        name: context.name,
        status: (context.status ?? "").toLowerCase(),
        conclusion: context.conclusion?.toLowerCase() ?? null,
        startedAt: context.startedAt,
        completedAt: context.completedAt,
      },
    ];
  });
}

/** Reads the check rollup of the pull request's own head commit, so runs of other pull requests on the same SHA never count. */
export async function fetchPullRequestCheckRuns(
  graphql: GraphqlQuery,
  repository: string,
  pullRequestNumber: number,
  headSha: string,
): Promise<CheckRun[]> {
  const [owner = "", name = ""] = repository.split("/");
  const contexts: RollupContext[] = [];
  let cursor: string | null = null;
  do {
    const page = (await graphql(CHECK_ROLLUP_QUERY, {
      owner,
      name,
      number: pullRequestNumber,
      cursor,
    })) as RollupPage;
    const commit = page.repository?.pullRequest?.commits.nodes[0]?.commit;
    if (!commit || commit.oid !== headSha) {
      throw new Error(`Pull request #${pullRequestNumber} head is no longer ${headSha}`);
    }
    const rollup = commit.statusCheckRollup?.contexts;
    if (!rollup) {
      return [];
    }
    contexts.push(...rollup.nodes);
    cursor = rollup.pageInfo.hasNextPage ? rollup.pageInfo.endCursor : null;
  } while (cursor !== null);
  return actionsCheckRuns(contexts, repository, pullRequestNumber);
}

export type CheckEvaluation =
  | { ok: true }
  | {
      ok: false;
      missing: string[];
      pending: string[];
      failing: { name: string; conclusion: string }[];
    };

/** App `Sync repair` approves eligible sync pull requests as. */
export const AUTO_APPROVER_LOGIN = "supabase-gh-app-delegator[bot]";

export interface PullRequestReview {
  user: { login: string } | null;
  state: string;
}

/**
 * Whether anyone's latest approving or blocking review requests changes; comments do not change a verdict. Every
 * reviewer counts because `author_association` hides private org membership; a maintainer dismisses a stray one.
 */
export function hasChangesRequested(reviews: PullRequestReview[]): boolean {
  return [...latestVerdicts(reviews).values()].includes("CHANGES_REQUESTED");
}

function latestVerdicts(reviews: PullRequestReview[]): Map<string, string> {
  const verdicts = new Map<string, string>();
  for (const review of reviews) {
    if (review.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
      verdicts.set(review.user.login, review.state);
    }
  }
  return verdicts;
}

export interface FastForwardIo {
  git: GitRunner;
  getPullRequest(): Promise<PullRequest>;
  listReviews(): Promise<PullRequestReview[]>;
  listCheckRuns(sha: string): Promise<CheckRun[]>;
  findOpenPullRequest(base: string, head: string): Promise<number | undefined>;
  listComments(): Promise<{ user: { login: string } | null; body: string }[]>;
  comment(body: string): Promise<void>;
  /** Dispatches `Sync branches` to let Claude resolve the `develop` → `next` merge again on this pull request. */
  dispatchResync(): Promise<void>;
}

export interface FastForwardInput {
  /** The commit the approving review was submitted against; a local dry run defaults to the live head. */
  reviewCommitId?: string;
  /** Login of the approving reviewer. */
  approver?: string;
  dryRun?: boolean;
}

export type FastForwardOutcome =
  | { status: "ignored"; reason: string }
  | { status: "fast-forwarded"; sha: string }
  | { status: "merged-after-resync"; sha: string }
  | { status: "resynced"; sha: string }
  | { status: "resync-dispatched"; resyncs: number }
  | { status: "refused"; reason: string }
  | { status: "dry-run"; reason: string };

export function classifyPromotion(
  headRef: string,
  baseRef: string,
  author?: PullRequestAuthor,
): Promotion | undefined {
  if (headRef === "develop" && baseRef === "main") {
    return { kind: "deploy", source: "develop", target: "main" };
  }
  if (headRef === "next" && baseRef === "develop") {
    return { kind: "cut", source: "next", target: "develop" };
  }
  const pair = findSyncPair(headRef, baseRef);
  if (pair && author?.login === RELEASE_BOT_LOGIN && author.type === "Bot") {
    return { kind: "sync", source: pair.source, target: pair.target };
  }
  return undefined;
}

function findSyncPair(headRef: string, baseRef: string) {
  return SYNC_PAIRS.find(
    ({ source, target }) => headRef === `sync/${source}-into-${target}` && baseRef === target,
  );
}

function recency(run: CheckRun): string {
  return run.completedAt ?? run.startedAt ?? "";
}

export function evaluateRequiredChecks(
  runs: CheckRun[],
  required: readonly string[] = REQUIRED_CHECKS,
): CheckEvaluation {
  const missing: string[] = [];
  const pending: string[] = [];
  const failing: { name: string; conclusion: string }[] = [];

  for (const name of required) {
    const latest = runs
      .filter((run) => run.name === name)
      .reduce<CheckRun | undefined>((best, run) => {
        if (!best) {
          return run;
        }
        const byTime = recency(run).localeCompare(recency(best));
        return byTime > 0 || (byTime === 0 && run.id > best.id) ? run : best;
      }, undefined);

    if (!latest) {
      missing.push(name);
    } else if (latest.status !== "completed") {
      pending.push(name);
    } else if (latest.conclusion !== "success") {
      failing.push({ name, conclusion: latest.conclusion ?? "unknown" });
    }
  }

  if (missing.length === 0 && pending.length === 0 && failing.length === 0) {
    return { ok: true };
  }
  return { ok: false, missing, pending, failing };
}

function compareStableTags(a: string, b: string): number {
  const left = a.slice(1).split(".").map(Number);
  const right = b.slice(1).split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

export function lastStableTag(tags: string[]): string | undefined {
  return tags
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .sort(compareStableTags)
    .at(-1);
}

export function isMajorPromotion(git: GitRunner, headSha: string, baseRef: string): boolean {
  const merged = gitOrThrow(git, ["tag", "--merged", `refs/remotes/origin/${baseRef}`]);
  const tag = lastStableTag(merged.split("\n").filter(Boolean));
  if (!tag) {
    throw new Error(`No stable release tag is reachable from ${baseRef}; cannot check for a major`);
  }
  const log = gitOrThrow(git, ["log", "--format=%H%x1f%B%x1e", `${tag}..${headSha}`]);
  const commits = log
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash = "", message = ""] = record.split("\x1f");
      return { hash, message };
    });
  return analyzeCommits({}, { commits, logger: { log() {} } }) === "major";
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function describeCheckFailure(evaluation: Extract<CheckEvaluation, { ok: false }>): string {
  const rows = [
    ...evaluation.missing.map((name) => `| ${name} | missing |`),
    ...evaluation.pending.map((name) => `| ${name} | not finished |`),
    ...evaluation.failing.map(({ name, conclusion }) => `| ${name} | ${conclusion} |`),
  ];
  return ["| Check | State |", "| -- | -- |", ...rows].join("\n");
}

async function refuse(
  io: FastForwardIo,
  input: FastForwardInput,
  reason: string,
  comment: string = reason,
): Promise<FastForwardOutcome> {
  await notify(io, input, comment);
  return { status: "refused", reason };
}

async function notify(io: FastForwardIo, input: FastForwardInput, body: string): Promise<void> {
  if (input.dryRun) {
    console.log(`[dry-run] would comment: ${body}`);
    return;
  }
  await io.comment(body);
}

function pushSha(
  io: FastForwardIo,
  input: FastForwardInput,
  sha: string,
  branch: string,
): { ok: true } | { ok: false; stderr: string } {
  if (input.dryRun) {
    console.log(`[dry-run] would push ${sha} to ${branch}`);
    return { ok: true };
  }
  const result = io.git(["push", "origin", `${sha}:refs/heads/${branch}`]);
  return result.status === 0 ? { ok: true } : { ok: false, stderr: result.stderr };
}

/** Resyncs Claude may run on one `develop` → `next` sync pull request after `next` moves. */
const MAX_RESYNCS = 2;
const RESYNC_MARKER = "<!-- fast-forward resync -->";
const WORKFLOW_BOT_LOGIN = "github-actions[bot]";

async function resyncSyncBranch(
  io: FastForwardIo,
  input: FastForwardInput,
  promotion: Promotion,
  headSha: string,
  syncBranch: string,
): Promise<FastForwardOutcome> {
  const { git } = io;
  const { target } = promotion;
  const targetRef = `refs/remotes/origin/${target}`;
  let resyncedSha = headSha;

  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
    gitOrThrow(git, ["fetch", "--no-tags", "origin", `+refs/heads/${target}:${targetRef}`]);
    const targetSha = gitOrThrow(git, ["rev-parse", targetRef]);
    gitOrThrow(git, ["checkout", "--detach", headSha]);
    const merge = git(["merge", "--no-edit", targetRef]);
    if (merge.status !== 0) {
      const files = git(["diff", "--name-only", "--diff-filter=U"]).stdout;
      git(["merge", "--abort"]);
      const list = files
        .split("\n")
        .filter(Boolean)
        .map((file) => `- \`${file}\``)
        .join("\n");
      if (promotion.source === "develop" && promotion.target === "next") {
        const conflict = `\`${target}\` moved since approval and merging it into \`${syncBranch}\` conflicts:\n\n${list}`;
        try {
          // Counts this workflow's own resync comments, so a sync resolved by hand gets the same two resyncs.
          const resyncs = (await io.listComments()).filter(
            (comment) =>
              comment.user?.login === WORKFLOW_BOT_LOGIN && comment.body.startsWith(RESYNC_MARKER),
          ).length;
          if (resyncs < MAX_RESYNCS) {
            if (input.dryRun) {
              return { status: "dry-run", reason: `would dispatch a resync of ${syncBranch}` };
            }
            // Posted before the dispatch, so a dispatch that fails still counts toward the limit.
            await io.comment(
              `${RESYNC_MARKER}\n${conflict}\n\nClaude is resolving the merge again on this pull request (resync ${resyncs + 1} of ${MAX_RESYNCS}).`,
            );
            await io.dispatchResync();
            return { status: "resync-dispatched", resyncs: resyncs + 1 };
          }
        } catch (error) {
          return refuse(
            io,
            input,
            `Starting the resync of ${syncBranch} failed`,
            `${conflict}\n\nStarting Claude's resync failed (${error instanceof Error ? error.message : String(error)}); resolve on the branch and re-approve.`,
          );
        }
      }
      return refuse(
        io,
        input,
        `Merging ${target} into ${syncBranch} conflicts`,
        `\`${target}\` moved since approval and merging it into \`${syncBranch}\` conflicts:\n\n${list}\n\nResolve on the branch and re-approve.`,
      );
    }
    resyncedSha = gitOrThrow(git, ["rev-parse", "HEAD"]);

    // A clean merge on top of the approved head carries the same trust as a clean sync, which also lands untested.
    if (input.dryRun) {
      console.log(`[dry-run] would push ${resyncedSha} to ${target}`);
      return { status: "dry-run", reason: `would land the re-synced ${syncBranch} on ${target}` };
    }
    if (pushMergedTarget(git, target, targetSha) === "pushed") {
      git(["push", "origin", "--delete", syncBranch]);
      await io.comment(
        `\`${target}\` moved since approval, so I merged the latest \`${target}\` into the approved head and landed it as ${short(resyncedSha)}.`,
      );
      return { status: "merged-after-resync", sha: resyncedSha };
    }
  }

  gitOrThrow(git, ["push", "origin", `${resyncedSha}:refs/heads/${syncBranch}`]);
  await io.comment(
    `\`${target}\` kept moving, so I merged the latest \`${target}\` into \`${syncBranch}\` (${short(resyncedSha)}). Re-approve once checks pass.`,
  );
  return { status: "resynced", sha: resyncedSha };
}

export async function runFastForward(
  io: FastForwardIo,
  input: FastForwardInput = {},
): Promise<FastForwardOutcome> {
  const { git } = io;
  const pullRequest = await io.getPullRequest();
  const promotion = classifyPromotion(pullRequest.head.ref, pullRequest.base.ref, pullRequest.user);
  const syncPair = findSyncPair(pullRequest.head.ref, pullRequest.base.ref);
  if (!promotion && !syncPair) {
    return { status: "ignored", reason: "not a fast-forward pull request" };
  }
  if (pullRequest.state !== "open") {
    return { status: "ignored", reason: `pull request is ${pullRequest.state}` };
  }
  if (!promotion) {
    return refuse(
      io,
      input,
      `sync pull request was not opened by ${RELEASE_BOT_LOGIN}`,
      `Not fast-forwarding \`${syncPair?.target}\`: sync pull requests must be opened by the \`Sync branches\` workflow. Close this pull request and run \`gh workflow run sync-branches.yml -f pair=${syncPair?.source}-into-${syncPair?.target}\` to open one.`,
    );
  }

  if (input.approver === AUTO_APPROVER_LOGIN && promotion.kind !== "sync") {
    return refuse(
      io,
      input,
      `${AUTO_APPROVER_LOGIN} cannot approve a ${promotion.kind} promotion`,
      `Not fast-forwarding \`${promotion.target}\`: an approval from \`${AUTO_APPROVER_LOGIN}\` does not move this promotion. A maintainer must approve it.`,
    );
  }

  const headSha = pullRequest.head.sha;
  const approvedSha = input.reviewCommitId ?? headSha;
  if (pullRequest.draft) {
    return refuse(io, input, "pull request is a draft");
  }
  // A change request or a dismissal can land between Sync repair's decision and this run.
  if (input.approver === AUTO_APPROVER_LOGIN) {
    const reviews = await io.listReviews();
    if (
      hasChangesRequested(reviews) ||
      latestVerdicts(reviews).get(AUTO_APPROVER_LOGIN) !== "APPROVED"
    ) {
      return refuse(
        io,
        input,
        "a reviewer requested changes or the approval was dismissed",
        `Not fast-forwarding \`${promotion.target}\`: a reviewer requested changes or dismissed \`${AUTO_APPROVER_LOGIN}\`'s approval. A maintainer approves once that is addressed.`,
      );
    }
  }
  if (approvedSha !== headSha) {
    return refuse(
      io,
      input,
      `approved ${short(approvedSha)} but head is ${short(headSha)}`,
      `You approved \`${short(approvedSha)}\` but the head is now \`${short(headSha)}\`. Re-approve the current head to fast-forward \`${promotion.target}\`.`,
    );
  }

  const evaluation = evaluateRequiredChecks(await io.listCheckRuns(headSha));
  if (!evaluation.ok) {
    return refuse(
      io,
      input,
      "required checks are not green on the head commit",
      `Not fast-forwarding \`${promotion.target}\`: required checks are not green on \`${short(headSha)}\`.\n\n${describeCheckFailure(evaluation)}\n\nOnce they pass (re-run or push as needed), re-approve.`,
    );
  }

  if (promotion.kind === "deploy") {
    gitOrThrow(git, ["fetch", "--no-tags", "origin", "+refs/tags/*:refs/tags/*"]);
  }
  const fetchRefs = [
    `+refs/heads/${promotion.target}:refs/remotes/origin/${promotion.target}`,
    `+refs/pull/${pullRequest.number}/head:refs/ff/pr-head`,
  ];
  gitOrThrow(git, ["fetch", "--no-tags", "origin", ...fetchRefs]);

  const fetchedHead = gitOrThrow(git, ["rev-parse", "refs/ff/pr-head"]);
  if (fetchedHead !== headSha) {
    return refuse(
      io,
      input,
      "head moved while fast-forwarding",
      `The head moved to \`${short(fetchedHead)}\` while fast-forwarding. Re-approve the current head.`,
    );
  }

  if (
    promotion.target === "main" &&
    !pullRequest.labels.some(({ name }) => name === RELEASE_MAJOR_LABEL) &&
    isMajorPromotion(git, headSha, promotion.target)
  ) {
    return refuse(
      io,
      input,
      "major release without the release-major label",
      `This deploy would release a new major version. Add the \`${RELEASE_MAJOR_LABEL}\` label and re-approve to proceed.`,
    );
  }

  const targetRef = `refs/remotes/origin/${promotion.target}`;
  const canFastForward = (): boolean =>
    git(["merge-base", "--is-ancestor", targetRef, headSha]).status === 0;

  // Source commits newer than the approved head reach the target through the next sync run.
  let targetMoved = !canFastForward();
  if (!targetMoved) {
    const push = pushSha(io, input, headSha, promotion.target);
    if (!push.ok) {
      gitOrThrow(git, [
        "fetch",
        "--no-tags",
        "origin",
        `+refs/heads/${promotion.target}:${targetRef}`,
      ]);
      if (canFastForward()) {
        throw new Error(`git push to ${promotion.target} failed: ${push.stderr}`);
      }
      targetMoved = true;
    }
  }

  if (targetMoved) {
    if (promotion.kind === "sync") {
      return resyncSyncBranch(io, input, promotion, headSha, pullRequest.head.ref);
    }
    const recovery =
      promotion.kind === "deploy"
        ? await describeMissingBackMerge(io)
        : "Update the branch and re-approve.";
    return refuse(
      io,
      input,
      `${promotion.target} moved since approval`,
      `\`${promotion.target}\` moved since approval, so it can no longer be fast-forwarded to \`${short(headSha)}\`. ${recovery}`,
    );
  }

  if (input.dryRun) {
    return { status: "dry-run", reason: `would fast-forward ${promotion.target}` };
  }
  if (promotion.kind === "sync") {
    git(["push", "origin", "--delete", pullRequest.head.ref]);
  }
  return { status: "fast-forwarded", sha: headSha };
}

// A deploy head is develop's tip, so main moving means develop lacks main, usually after a hotfix.
async function describeMissingBackMerge(io: FastForwardIo): Promise<string> {
  let syncPullRequest: number | undefined;
  try {
    syncPullRequest = await io.findOpenPullRequest("develop", "sync/main-into-develop");
  } catch (error) {
    // The refusal comment matters more than naming the sync pull request.
    console.log(`::warning::Could not look up the sync pull request: ${String(error)}`);
  }
  if (syncPullRequest !== undefined) {
    return `\`main\` has commits that \`develop\` does not, usually a hotfix, and the back-merge is waiting in #${syncPullRequest}. Resolve and approve that pull request, then re-approve this one once \`develop\` contains \`main\`.`;
  }
  return "`main` has commits that `develop` does not, usually a hotfix. `Sync branches` merges `main` into `develop` after a stable release; if it has not run, dispatch it with `gh workflow run sync-branches.yml -f pair=main-into-develop`, then re-approve once `develop` contains `main`.";
}

function makeIo(token: string, repository: string, prNumber: number): FastForwardIo {
  const owner = repository.split("/")[0] ?? "";
  return {
    git: makeGit(process.cwd()),
    getPullRequest: () =>
      githubRequest<PullRequest>(token, `/repos/${repository}/pulls/${prNumber}`),
    async listReviews() {
      const reviews: PullRequestReview[] = [];
      for (let page = 1; ; page += 1) {
        const batch = await githubRequest<PullRequestReview[]>(
          token,
          `/repos/${repository}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
        );
        reviews.push(...batch);
        if (batch.length < 100) {
          return reviews;
        }
      }
    },
    listCheckRuns: (sha) =>
      fetchPullRequestCheckRuns(
        (query, variables) => githubGraphql(token, query, variables),
        repository,
        prNumber,
        sha,
      ),
    async findOpenPullRequest(base, head) {
      const query = new URLSearchParams({ state: "open", base, head: `${owner}:${head}` });
      const pulls = await githubRequest<{ number: number }[]>(
        token,
        `/repos/${repository}/pulls?${query}`,
      );
      return pulls[0]?.number;
    },
    async listComments() {
      const comments: { user: { login: string } | null; body: string }[] = [];
      for (let page = 1; ; page += 1) {
        const batch = await githubRequest<typeof comments>(
          token,
          `/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`,
        );
        comments.push(...batch);
        if (batch.length < 100) {
          return comments;
        }
      }
    },
    async comment(body) {
      await githubRequest(token, `/repos/${repository}/issues/${prNumber}/comments`, {
        body,
      });
    },
    async dispatchResync() {
      const { default_branch: ref } = await githubRequest<{ default_branch: string }>(
        token,
        `/repos/${repository}`,
      );
      await githubRequest(
        token,
        `/repos/${repository}/actions/workflows/sync-branches.yml/dispatches`,
        {
          ref,
          inputs: { pair: "develop-into-next", resync_pr: String(prNumber) },
        },
      );
    },
  };
}

function parseArguments(args: string[]): { prNumber: number; dryRun: boolean } {
  const dryRun = args.includes("--dry-run");
  const flag = args.indexOf("--pr");
  const prNumber = Number(flag >= 0 ? args[flag + 1] : process.env.PR_NUMBER);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Usage: fast-forward.ts [--pr <number>] [--dry-run] (or set PR_NUMBER)");
  }
  return { prNumber, dryRun };
}

function reviewerLogin(event: unknown): string | undefined {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;
  const review = isRecord(event) ? event.review : undefined;
  const user = isRecord(review) ? review.user : undefined;
  const login = isRecord(user) ? user.login : undefined;
  return typeof login === "string" ? login : undefined;
}

async function main(): Promise<void> {
  const { prNumber, dryRun } = parseArguments(process.argv.slice(2));
  const repository = process.env.REPOSITORY ?? requireEnv("GITHUB_REPOSITORY");
  const io = makeIo(requireEnv("GH_TOKEN"), repository, prNumber);
  const reviewCommitId = process.env.REVIEW_COMMIT_ID || undefined;
  if (!reviewCommitId && !dryRun) {
    throw new Error("REVIEW_COMMIT_ID is required");
  }
  // Read from the event so a sync PR running an older copy of the workflow still identifies the approver.
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const approver = eventPath
    ? reviewerLogin(JSON.parse(readFileSync(eventPath, "utf8")))
    : undefined;
  const outcome = await runFastForward(io, { reviewCommitId, approver, dryRun });
  console.log(JSON.stringify(outcome));
  if (outcome.status === "refused") {
    console.error(`::error::${outcome.reason}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
