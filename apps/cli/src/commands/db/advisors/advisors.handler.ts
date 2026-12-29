import { Effect, Option } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import {
  resolveTarget,
  type ResolvedTarget,
} from "../../../command-internal/target/resolve-target.ts";
import { CommandUX, ManagedExit } from "../../../command-internal/command-executor.ts";
import { CommandCredentials } from "../../../auth/command-credentials.service.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { missingAccessTokenMessage } from "../../../auth/access-token.ts";
import { failsOn } from "../../../command-internal/fail-on.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { collectLocalAdvisorLints } from "../../../command-internal/advisors/advisors.local.ts";
import type { DbAdvisorsFlags } from "./advisors.command.ts";
import {
  DbAdvisorsFailOnError,
  DbAdvisorsInvalidTokenError,
  DbAdvisorsNotLoggedInError,
} from "../../../command-internal/advisors/advisors.errors.ts";
import {
  filterAdvisorLints,
  ADVISORS_LEVEL_ENUM,
  type AdvisorLint,
} from "../../../command-internal/advisors/advisors.format.ts";
import {
  fetchPerformanceAdvisors,
  fetchSecurityAdvisors,
} from "../../../command-internal/advisors/advisors.linked.ts";

/** Established output-contract suggestion for a missing/invalid access token. */
const loginSuggestion = (): string => `Run ${aqua("supabase login")} first.`;

/** Gathers the linked project's lints from the Management API, never from its database. */
const collectLinkedAdvisorLints = Effect.fn("db.advisors.runLinked")(function* (
  target: Extract<ResolvedTarget, { readonly kind: "linked" }>,
  advisorType: string,
  level: string,
) {
  const credentials = yield* CommandCredentials;
  const linkedProjectCache = yield* LinkedProjectCache;

  const { ref } = target;

  // The linked-project cache is written whenever the project ref was resolved, even when a later
  // step fails.
  return yield* Effect.gen(function* () {
    // The access token is validated against the `sbp_` pattern before calling the API: a
    // malformed token maps to the invalid-token error, an absent token to missing.
    const tokenOpt = yield* credentials.getAccessToken.pipe(
      Effect.catchTag("InvalidAccessTokenError", (cause) =>
        Effect.fail(
          new DbAdvisorsInvalidTokenError({
            message: cause.message,
            suggestion: loginSuggestion(),
            // Preserve the token source so an env-provided malformed token keeps
            // its `set_env_var` remediation instead of degrading to `supabase login`.
            source: cause.source,
          }),
        ),
      ),
    );
    if (Option.isNone(tokenOpt)) {
      return yield* new DbAdvisorsNotLoggedInError({
        message: missingAccessTokenMessage(),
        suggestion: loginSuggestion(),
      });
    }

    const lints: Array<AdvisorLint> = [];
    if (advisorType === "all" || advisorType === "security") {
      lints.push(...(yield* fetchSecurityAdvisors(ref)));
    }
    if (advisorType === "all" || advisorType === "performance") {
      lints.push(...(yield* fetchPerformanceAdvisors(ref)));
    }
    // The endpoint selection already applied the type filter, so filter by "all".
    return filterAdvisorLints(lints, "all", level);
  }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
});

export const dbAdvisors = Effect.fn("db.advisors")(function* (flags: DbAdvisorsFlags) {
  const ux = yield* CommandUX;
  yield* ux.writeStderrLine(
    "supabase db advisors is planned for deprecation in a future release. It remains supported; consider supabase issues for security, performance, and health checks.",
  );
  const dnsResolver = yield* DnsResolverFlag;
  const target = yield* resolveTarget(flags);

  const advisorType = Option.getOrElse(flags.type, () => "all");
  const level = Option.getOrElse(flags.level, () => "warn");
  const failOn = Option.getOrElse(flags.failOn, () => "none");
  yield* Effect.annotateCurrentSpan({
    "db.conn_type": target.kind,
    "advisor.type": advisorType,
    "advisor.level": level,
    "advisor.fail_on": failOn,
  });

  // Linked goes through the Management API; local and `--db-url` read the database directly.
  const filtered =
    target.kind === "linked"
      ? yield* collectLinkedAdvisorLints(target, advisorType, level)
      : filterAdvisorLints(
          yield* collectLocalAdvisorLints(target, dnsResolver),
          advisorType,
          level,
        );
  yield* Effect.annotateCurrentSpan("advisor.reported_count", filtered.length);

  const failed = failsOn(
    filtered,
    (lint) => lint.level,
    ADVISORS_LEVEL_ENUM.toEnum(failOn),
    ADVISORS_LEVEL_ENUM,
  );
  return {
    output: { results: filtered, message: "db advisors" as const },
    exit: failed
      ? ManagedExit.failure(
          new DbAdvisorsFailOnError({ message: `fail-on is set to ${failOn}, non-zero exit` }),
        )
      : undefined,
  };
});
