import { Effect, Option } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import {
  resolveTarget,
  type ResolvedTarget,
} from "../../../command-internal/target/resolve-target.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandCredentials } from "../../../auth/command-credentials.service.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { missingAccessTokenMessage } from "../../../auth/access-token.ts";
import { failsOn } from "../../../command-internal/fail-on.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DbConnection, type DbSession } from "../../../command-internal/db-connection.service.ts";
import { hostedMutationPreapproval } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import {
  preflightMigrationChecks,
  readMigrationCheckFindings,
} from "../../../command-internal/migration-checks.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { collectLocalAdvisorLints } from "../../../command-internal/advisors/advisors.local.ts";
import type { DbAdvisorsFlags } from "./advisors.command.ts";
import {
  DbAdvisorsBaselineError,
  DbAdvisorsFailOnError,
  DbAdvisorsInvalidTokenError,
  DbAdvisorsNotLoggedInError,
  DbAdvisorsQueryError,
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
import {
  baselineRules,
  loadBaselinePolicy,
  requireBaselineConfig,
  writeBaseline,
} from "./advisors.baseline.ts";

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

/** Runs `use` on a connection to the target database. */
const withSession = <A, E, R>(
  target: ResolvedTarget,
  dnsResolver: "native" | "https",
  use: (session: DbSession) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const resolver = yield* DbConfigResolver;
    const dbConn = yield* DbConnection;
    const cfg = yield* resolver.resolveConnection({
      target,
      dnsResolver,
      password: Option.none(),
      networkBanRemoval: yield* hostedMutationPreapproval,
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* dbConn.connect(cfg.conn, { isLocal: cfg.isLocal, dnsResolver });
        return yield* use(session);
      }),
    );
  });

/**
 * `--baseline`: reads every current finding for the `[db.migrations.checks]` rules that are not
 * off, with the read `db push` runs and this checkout's `[api].schemas`, and records it in
 * `[db.migrations.checks.exclude]`.
 */
const runBaseline = Effect.fn("db.advisors.baseline")(function* (
  target: ResolvedTarget,
  dnsResolver: "native" | "https",
) {
  const checks = yield* loadBaselinePolicy(target.kind === "linked" ? target.ref : undefined);
  // Before the connection: a remote read creates a login role first.
  yield* requireBaselineConfig();
  yield* preflightMigrationChecks({ ...checks, skip: false });
  const read = withSession(target, dnsResolver, (session) =>
    readMigrationCheckFindings(session, checks).pipe(
      Effect.catchTag(
        "DbExecError",
        (cause) => new DbAdvisorsQueryError({ message: `failed to query lints: ${cause.message}` }),
      ),
    ),
  );
  const findings =
    baselineRules(checks.policy).length === 0
      ? []
      : target.kind === "linked"
        ? yield* read.pipe(Effect.ensuring((yield* LinkedProjectCache).cache(target.ref)))
        : yield* read;
  return yield* writeBaseline(
    checks.policy,
    findings.flatMap((finding) =>
      finding.schema === null || finding.name === null
        ? []
        : [{ rule: finding.rule, schema: finding.schema, name: finding.name }],
    ),
    checks.appliedRemote,
  );
});

export const dbAdvisors = Effect.fn("db.advisors")(function* (flags: DbAdvisorsFlags) {
  const ux = yield* CommandUX;
  yield* ux.writeStderrLine(
    "supabase db advisors is planned for deprecation in a future release. It remains supported; consider supabase issues for security, performance, and health checks.",
  );
  const dnsResolver = yield* DnsResolverFlag;
  const target = yield* resolveTarget(flags);
  if (flags.baseline) {
    if (Option.isSome(flags.type) || Option.isSome(flags.level) || Option.isSome(flags.failOn)) {
      return yield* new DbAdvisorsBaselineError({
        message:
          "--baseline records every current security check finding and cannot be combined with --type, --level or --fail-on.",
        reason: "flags",
      });
    }
    yield* Effect.annotateCurrentSpan({ "db.conn_type": target.kind, "advisor.baseline": true });
    const { baseline, text } = yield* runBaseline(target, dnsResolver);
    return { output: { baseline }, hookData: { baselineText: text } };
  }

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
    exitReason: failed
      ? new DbAdvisorsFailOnError({ message: `fail-on is set to ${failOn}, non-zero exit` })
      : undefined,
  };
});
