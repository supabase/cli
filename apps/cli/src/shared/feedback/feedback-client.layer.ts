import { createClient } from "@supabase/supabase-js";
import { Effect, Layer } from "effect";
import type { Database } from "./database.types.ts";
import type { FeedbackSubmission } from "./feedback-client.service.ts";
import { FeedbackBackendError, FeedbackClient } from "./feedback-client.service.ts";
import { isBuiltinProfileName, type ProfileName } from "../../command-internal/profile.ts";

/**
 * Feedback backend connection config. The keys are publishable (anon) keys,
 * safe to commit. Submissions go exclusively through the SECURITY DEFINER
 * `submit_interfaces_feedback` RPC (there is no insert grant on the table),
 * which returns a server-generated delete token exactly once. Deletes are
 * gated by an RLS policy that compares the row's `delete_token` against the
 * `x-feedback-token` request header — plus matching `x-feedback-project-ref`
 * / `x-feedback-user-id` headers when the row was submitted with them. The
 * CLI never reads a row; CLI-2406 removes the backend read path.
 */
interface FeedbackEnvironment {
  readonly url: string;
  readonly key: string;
}

const FEEDBACK_STAGING: FeedbackEnvironment = {
  url: "https://actixlblmrqglneypada.supabase.co",
  key: "sb_publishable_wLdx7w89KWFq-39s4emmnA__9XR9r-_",
};

const FEEDBACK_PRODUCTION: FeedbackEnvironment = {
  url: "https://xguihxuzqibwxjnimxev.supabase.co",
  key: "sb_publishable__4DBgvrDe7ec234wnvCAog_LPzBtkQe",
};

const REQUEST_TIMEOUT_MS = 10_000;

interface FeedbackClientOptions {
  readonly environment: FeedbackEnvironment;
  /**
   * Injectable transport. Production wires the debug/DoH fetch
   * (`feedbackFetch` in `feedback.layers.ts`) so `--debug` and
   * `--dns-resolver https` apply; hermetic tests inject a recording fake.
   */
  readonly fetch?: typeof globalThis.fetch;
}

// Built-in profile → feedback environment, mirroring how the Management API url follows the
// resolved profile: staging profiles post to the persistent staging branch of the production
// feedback project. Keyed by every built-in, so a new built-in must pick one.
const FEEDBACK_BY_PROFILE: Readonly<Record<ProfileName, FeedbackEnvironment>> = {
  supabase: FEEDBACK_PRODUCTION,
  "supabase-staging": FEEDBACK_STAGING,
  "supabase-local": FEEDBACK_STAGING,
  snap: FEEDBACK_PRODUCTION,
};

/**
 * The feedback environment for a profile name. Routing goes by name, so a profile file named like a
 * built-in uses that built-in's environment; any other name uses production.
 */
export function feedbackEnvironment(profile: string): FeedbackEnvironment {
  return isBuiltinProfileName(profile) ? FEEDBACK_BY_PROFILE[profile] : FEEDBACK_PRODUCTION;
}

type RpcArgs = Database["public"]["Functions"]["submit_interfaces_feedback"]["Args"];

// `user_id` is the gotrue user UUID the handler read from the persisted
// telemetry identity — best-effort attribution, omitted when logged out or
// when telemetry consent is denied. A row submitted with it additionally
// requires the matching `x-feedback-user-id` header on delete (RLS).
function toRpcArgs(submission: FeedbackSubmission): RpcArgs {
  const { context } = submission;
  return {
    feedback: submission.message,
    user_agent: context.userAgent,
    ...(submission.projectRef === undefined ? {} : { project_ref: submission.projectRef }),
    ...(submission.userId === undefined ? {} : { user_id: submission.userId }),
    metadata: {
      cli_version: context.cliVersion,
      source: "cli",
      os: context.os,
      arch: context.arch,
      is_agent: context.isAgent,
      ...(context.agentName === undefined ? {} : { agent_name: context.agentName }),
    },
  };
}

export function feedbackClientLayer(options: FeedbackClientOptions): Layer.Layer<FeedbackClient> {
  return Layer.sync(FeedbackClient, () => {
    const client = createClient<Database>(options.environment.url, options.environment.key, {
      auth: { persistSession: false },
      global: options.fetch === undefined ? {} : { fetch: options.fetch },
    });

    // postgrest-js reports every failure as a returned `error`, never a
    // rejection: a PostgREST error envelope keeps the HTTP status, while a
    // thrown/timed-out/aborted fetch is converted to an envelope with
    // `status: 0`. That status is the typed discriminator between a backend
    // response and a transport failure. (`tryPromise`'s catch is only a safety
    // net for a genuinely thrown builder error and is treated as transport.)
    // Each request aborts on whichever fires first: fiber interruption (the
    // signal `Effect.tryPromise` hands us — Ctrl-C must not let an in-flight
    // submit commit after the command is cancelled) or the 10s timeout.
    const run = <A>(
      operation: FeedbackBackendError["operation"],
      request: (signal: AbortSignal) => PromiseLike<{
        data: A;
        error: { message: string } | null;
        count?: number | null;
        status: number;
      }>,
    ) =>
      Effect.tryPromise({
        try: (signal) =>
          request(AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])),
        catch: (cause) =>
          new FeedbackBackendError({
            message: cause instanceof Error ? cause.message : String(cause),
            operation,
            reason: "transport",
          }),
      }).pipe(
        // oxlint-disable-next-line effecttsgo/flat-map-conditional-to-filter-or-fail -- the failure branch needs error narrowed to non-null
        Effect.flatMap((response) =>
          response.error === null
            ? Effect.succeed(response)
            : Effect.fail(
                new FeedbackBackendError({
                  message: response.error.message,
                  operation,
                  reason: response.status === 0 ? "transport" : "response",
                }),
              ),
        ),
      );

    return FeedbackClient.of({
      submit: Effect.fn("FeedbackClient.submit")(function* (submission) {
        const { data } = yield* run("submit", (signal) =>
          client.rpc("submit_interfaces_feedback", toRpcArgs(submission)).abortSignal(signal),
        );
        if (typeof data === "string" && data.length > 0) {
          return { deleteToken: data };
        }
        return yield* new FeedbackBackendError({
          message: "feedback backend returned no delete token",
          operation: "submit",
          reason: "response",
        });
      }),

      delete: Effect.fn("FeedbackClient.delete")(function* (token, context) {
        const { count } = yield* run("delete", (signal) => {
          // The `delete_token=eq.` filter satisfies PostgREST's filterless-delete
          // rejection; the `x-feedback-token` header is the actual security
          // boundary (RLS matches zero rows without it). `count: "exact"` asks
          // for a Content-Range so the caller can tell a matched delete from a
          // zero-row one.
          let request = client
            .from("interfaces_feedback")
            .delete({ count: "exact" })
            .eq("delete_token", token)
            .setHeader("x-feedback-token", token)
            .abortSignal(signal);
          if (context?.projectRef !== undefined) {
            request = request.setHeader("x-feedback-project-ref", context.projectRef);
          }
          if (context?.userId !== undefined) {
            request = request.setHeader("x-feedback-user-id", context.userId);
          }
          return request;
        });
        return { deleted: count === 1 };
      }),
    });
  });
}
