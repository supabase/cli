import { Effect, FileSystem, Option, Path, Redacted } from "effect";

import { CommandProject } from "../command-project.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { PROJECT_REF_PATTERN, type ProjectRefSource } from "../../config/project-ref.service.ts";
import { CommandTarget } from "../../shared/output/command-target.service.ts";
import { readLinkSnapshotSoft } from "../../shared/config/link-snapshot.ts";
import { isHostedDbHost } from "../supabase-tls.ts";
import { recordTargetProject, resolveHostedRemote, selectTarget } from "./remote-resolution.ts";
import { refFromDbUrl } from "./target-deprecation.ts";
import type { TargetFlagValues } from "./target-flags.ts";
import { linkedAlternativeHint } from "./target-identity.ts";
import { TargetPolicy } from "./target-policy.ts";
import { TargetSelectorConflictError } from "./target.errors.ts";
import { passedStackSelectorFlag, rejectStackSelectorOnLegacy } from "../stack-target.ts";

export type ResolvedTarget =
  | { readonly kind: "local" }
  | {
      readonly kind: "linked";
      readonly ref: string;
      readonly source: ProjectRefSource;
      readonly matchesLinkedRef: boolean;
      /** The branch name or UUID `--remote` was given, when it named one. */
      readonly branch?: string | undefined;
      /** The linked project the branch was found under, when it was looked up through one. */
      readonly parentRef?: string | undefined;
      /** Whether the branch is the production branch, when its lookup said so. */
      readonly isDefault?: boolean | undefined;
      /** The IPv4 pooler URL the link recorded, present only when `ref` is the linked ref. */
      readonly poolerUrl?: string | undefined;
    }
  | { readonly kind: "db-url"; readonly url: Redacted.Redacted<string> };

export type LinkedTarget = Extract<ResolvedTarget, { readonly kind: "linked" }>;

type SelectedBy = "flag" | "default";

const hintLinkedAlternative = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { workdir, projectId } = yield* CommandSettings;
  const link = yield* readLinkSnapshotSoft(fs, path, workdir);
  const linkedRef = Option.filter(
    Option.orElse(projectId, () => link.ref),
    (ref) => PROJECT_REF_PATTERN.test(ref),
  );
  if (Option.isNone(linkedRef)) return;
  const cell = yield* Effect.serviceOption(CommandTarget);
  if (Option.isNone(cell)) return;
  yield* cell.value.hintLocal(linkedAlternativeHint({ ref: linkedRef.value, cache: link.parent }));
});

// Telemetry gets the project ref and nothing else from a database URL: never the URL, its
// password, host or user. `refFromDbUrl` reads a pooler user on any host, and a host list or a
// `host` or `user` query parameter makes the connection go elsewhere, so each is ruled out first.
const recordDbUrlProject = Effect.fnUntraced(function* (url: string) {
  const { projectHost, poolerHost, profileSource } = yield* CommandSettings;
  if (profileSource !== "builtin") return;
  const ref = refFromDbUrl(url, projectHost);
  if (ref === undefined) return;
  const { hostname, searchParams } = new URL(url);
  if (searchParams.has("host") || searchParams.has("user")) return;
  const isSingleHost = /^[a-z0-9.-]+$/i.test(hostname);
  if (!isSingleHost) return;
  if (!isHostedDbHost(hostname, projectHost, poolerHost)) return;
  yield* recordTargetProject(ref);
});

/** The selector that picked a remote target, named the way the user typed it. */
const remoteFlagOf = (flags: TargetFlagValues): string =>
  flags.linked
    ? "--linked"
    : Option.isSome(flags.dbUrl ?? Option.none())
      ? "--db-url"
      : Option.isSome(flags.projectRef)
        ? "--project-ref"
        : Option.isSome(flags.projectId ?? Option.none())
          ? "--project-id"
          : "--remote";

/** `--stack` names a local stack, so a remote selector beside it is a conflict. */
const rejectRemoteStackSelector = Effect.fnUntraced(function* (flags: TargetFlagValues) {
  const flag = yield* passedStackSelectorFlag;
  if (flag === undefined) return;
  const remote = remoteFlagOf(flags);
  return yield* new TargetSelectorConflictError({
    flags: [flag, remote],
    message: `${flag} selects a local stack and cannot be combined with ${remote}.`,
    suggestion: `Drop ${flag} to target the remote database, or drop ${remote} to target the local stack.`,
  });
});

/**
 * Resolves the target a `selectable` command acts on: `--remote` (or a deprecated alias) picks a
 * linked project, a branch or a database URL, and no selector means the local stack.
 */
export const resolveTarget = Effect.fn("Target.resolve")(function* (flags: TargetFlagValues) {
  const policy = yield* TargetPolicy;
  if (policy.group !== "selectable") {
    return yield* Effect.die(
      new Error(`resolveTarget needs a selectable command, not "${policy.group}"`),
    );
  }
  const { selection } = yield* selectTarget(flags);

  const finish = Effect.fnUntraced(function* (target: ResolvedTarget, selectedBy: SelectedBy) {
    yield* Effect.annotateCurrentSpan({
      "target.kind": target.kind,
      "target.selection": selectedBy,
    });
    return target;
  });

  switch (selection._tag) {
    case "Local":
      yield* rejectStackSelectorOnLegacy;
      return yield* finish({ kind: "local" }, "flag");
    case "DbUrl":
      yield* rejectRemoteStackSelector(flags);
      yield* recordDbUrlProject(selection.url);
      return yield* finish({ kind: "db-url", url: Redacted.make(selection.url) }, "flag");
    case "Default":
      yield* rejectStackSelectorOnLegacy;
      yield* hintLinkedAlternative();
      return yield* finish({ kind: "local" }, "default");
    case "Linked":
    case "Ref":
    case "Branch":
      yield* rejectRemoteStackSelector(flags);
      return yield* finish(yield* resolveHostedRemote(selection), "flag");
  }
});

/** Use when resolving a linked target warrants a cache attempt even if the handler later fails. */
export const resolveTargetAndRegisterLinkedProject = Effect.fnUntraced(function* (
  flags: TargetFlagValues,
) {
  const target = yield* resolveTarget(flags);
  if (target.kind === "linked") {
    const project = yield* CommandProject;
    yield* project.register(target.ref);
  }
  return target;
});
