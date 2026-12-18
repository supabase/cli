import { SupabaseApiInputError, type SupabaseApiError } from "@supabase/api/effect";
import { Effect, Option, Schema } from "effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientError from "effect/http/HttpClientError";

import type { PlanGateEntitlement } from "../shared/output/normalize-error.ts";

// HttpClientError reasons that indicate the server returned an actual response (vs a transport
// failure). Anything in this set surfaces as an `UnexpectedStatusError`; everything else maps
// to a `NetworkError`.
const RESPONSE_ERROR_TAGS: ReadonlySet<HttpClientError.HttpClientErrorReason["_tag"]> = new Set([
  "StatusCodeError",
  "DecodeError",
  "EmptyBodyError",
]);

// Caps the response body that gets embedded in error structures. The Management API is
// trusted, but capping prevents oversized error envelopes from flooding `--output-format json`
// and avoids forwarding arbitrary bytes verbatim if the trust boundary ever changes.
const MAX_BODY_LEN = 1024;

/**
 * Truncates and sanitizes a response body for inclusion in an error message.
 * Shared by handlers that read raw response bodies (`executeRaw` callers) and
 * `mapHttpError`, so both apply the same defense-in-depth.
 */
export function sanitizeErrorBody(input: string): string {
  const capped = input.length > MAX_BODY_LEN ? input.slice(0, MAX_BODY_LEN) : input;
  return stripControlChars(capped);
}

/**
 * Sanitizes an API-provided name (branch/project/org) for inline embedding in
 * a single-line terminal message. Collapses `\n`/`\t` — preserved by
 * `sanitizeErrorBody` for JSON readability — to a single space, so a hostile
 * name can't forge additional output lines.
 */
export function sanitizeInlineName(input: string): string {
  return sanitizeErrorBody(input).replace(/[\n\t]+/g, " ");
}

/**
 * Renders `name (ref)` when `name` is non-empty after sanitization via
 * {@link sanitizeInlineName}, or bare `ref` otherwise. Gating on the
 * sanitized length (not the raw input's) keeps a name of only control
 * characters from rendering as `` (ref)`` with a phantom leading space.
 */
export function formatNamedRef(name: string | undefined, ref: string): string {
  const safeRef = sanitizeInlineName(ref);
  const safeName = name === undefined ? undefined : sanitizeInlineName(name);
  return safeName === undefined || safeName.length === 0 ? safeRef : `${safeName} (${safeRef})`;
}

// Strips ASCII control chars, DEL, C1 controls (U+0080-U+009F, e.g. the CSI
// equivalent U+009B), bidi override chars (can reorder/hide terminal text),
// and Unicode line separators — defense-in-depth against escape injection,
// spoofing, and log-line fracturing. `\n` and `\t` are kept for JSON readability.
function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const isLowCtrl = code < 0x20 && code !== 0x09 && code !== 0x0a;
    const isDel = code === 0x7f;
    const isCr = code === 0x0d;
    const isC1 = code >= 0x80 && code <= 0x9f;
    const isBidiControl =
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isLineSeparator = code === 0x2028 || code === 0x2029;
    if (isLowCtrl || isDel || isCr || isC1 || isBidiControl || isLineSeparator) continue;
    out += input[i];
  }
  return out;
}

/**
 * The generic status-message shape a `statusMessage` callback (passed to
 * `mapHttpError`/`classifyProjectLookupError`) falls back to when it has no
 * purpose-written message for the status it received.
 */
export function unexpectedStatusMessage(status: number, body: string): string {
  return `unexpected status ${status}: ${body}`;
}

/** Shared remediation for Management API requests rejected with HTTP 401. */
export const AUTHENTICATION_FAILED_STATUS_MESSAGE =
  "Authentication failed: your access token is invalid or has expired. Run `supabase login` to re-authenticate.";

export type NetworkErrorFactory<E> = new (args: {
  readonly message: string;
  readonly decode?: boolean;
}) => E;

export type StatusErrorFactory<E> = new (args: {
  readonly status: number;
  readonly body: string;
  readonly message: string;
  readonly entitlement?: PlanGateEntitlement;
}) => E;

const FEATURE_KEY_PATTERN = /^[\w.-]{1,128}$/;
const MAX_UPGRADE_URL_LEN = 2048;
const ORG_BILLING_PATH = /\/org\/[^/]+\/billing\/?$/;

function readString(obj: unknown, key: string): string {
  if (typeof obj === "object" && obj !== null && key in obj) {
    const value = (obj as Record<string, unknown>)[key];
    return typeof value === "string" ? value : "";
  }
  return "";
}

// The parsed `href` percent-encodes control and bidi characters, so the URL is safe to print.
function normalizeUpgradeUrl(raw: string): string | undefined {
  if (raw.length > MAX_UPGRADE_URL_LEN || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  const isWebUrl = url.protocol === "https:" || url.protocol === "http:";
  const hasCredentials = url.username !== "" || url.password !== "";
  if (!isWebUrl || hasCredentials) return undefined;
  // The dashboard's plan panel reports `source` as where the visit came from.
  const opensNoPanel = !url.searchParams.has("panel");
  if (ORG_BILLING_PATH.test(url.pathname) && opensNoPanel) {
    url.searchParams.set("panel", "subscriptionPlan");
  }
  url.searchParams.set("source", "cli");
  return url.href;
}

interface PlanGate {
  readonly entitlement: PlanGateEntitlement;
  readonly apiUpgradeUrl: string;
}

/**
 * Reads the Management API's plan-gate error body,
 * `{ error: { code: "entitlement_required", feature, upgrade_url? } }`.
 * A gate with a valid `feature` is returned without `upgrade_url` when the URL is absent or unsafe to print.
 * Hand-validated: the packages/api codegen emits no non-2xx schemas.
 */
function parsePlanGateEnvelope(body: unknown): PlanGate | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { readonly error?: unknown }).error;
  if (readString(error, "code") !== "entitlement_required") return undefined;
  const feature = readString(error, "feature");
  if (!FEATURE_KEY_PATTERN.test(feature)) return undefined;
  const apiUpgradeUrl = readString(error, "upgrade_url");
  const upgradeUrl = normalizeUpgradeUrl(apiUpgradeUrl);
  const entitlement = upgradeUrl === undefined ? { feature } : { feature, upgrade_url: upgradeUrl };
  return { entitlement, apiUpgradeUrl };
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function readPlanGate(status: number, rawBody: string): PlanGate | undefined {
  if (status < 400 || status >= 500) return undefined;
  return parsePlanGateEnvelope(Option.getOrUndefined(decodeJson(rawBody)));
}

/** The `entitlement` field a Management API response adds to a status error built by `mapHttpError` or an `executeRaw` caller. */
export function planGateFromResponse(
  status: number,
  rawBody: string,
): { readonly entitlement?: PlanGateEntitlement } {
  const planGate = readPlanGate(status, rawBody);
  return planGate === undefined ? {} : { entitlement: planGate.entitlement };
}

/** Swaps the API's upgrade link in error text that embeds the response body for the link `planGateFromResponse` returns, so a plan-gated error prints one link. */
export function markPlanGateLink(text: string, status: number, rawBody: string): string {
  const planGate = readPlanGate(status, rawBody);
  const upgradeUrl = planGate?.entitlement.upgrade_url;
  if (planGate === undefined || upgradeUrl === undefined) return text;
  return text.replaceAll(planGate.apiUpgradeUrl, () => upgradeUrl);
}

/**
 * Builds an error mapper that classifies a `SupabaseApiError` into either a
 * typed network error or a typed unexpected-status error. Shared by command
 * families for consistent dispatch logic, body truncation, and the
 * `RESPONSE_ERROR_TAGS` policy.
 *
 * `networkMessage` and `statusMessage` build the exact error-message wording
 * each command's established output and tests expect.
 */
export function mapHttpError<N, S>(opts: {
  readonly networkError: NetworkErrorFactory<N>;
  readonly statusError: StatusErrorFactory<S>;
  readonly networkMessage: (cause: string) => string;
  readonly statusMessage: (status: number, body: string) => string;
}): (
  cause: SupabaseApiError,
) => Effect.Effect<never, N | S | SupabaseApiInputError | HttpBody.HttpBodyError> {
  return (cause) =>
    Effect.gen(function* () {
      if (cause instanceof SupabaseApiInputError || cause instanceof HttpBody.HttpBodyError) {
        // Client-side validation/build failures: keep their identity, since
        // this generic mapper can't safely reclassify them as response errors.
        return yield* cause;
      }
      if (HttpClientError.isHttpClientError(cause)) {
        if (RESPONSE_ERROR_TAGS.has(cause.reason._tag) && cause.response !== undefined) {
          const status = cause.response.status;
          const rawBody = yield* cause.response.text.pipe(
            Effect.orElseSucceed(() => cause.reason.description ?? ""),
          );
          const body = sanitizeErrorBody(rawBody);
          return yield* Effect.fail(
            new opts.statusError({
              status,
              body,
              message: opts.statusMessage(status, markPlanGateLink(body, status, rawBody)),
              ...planGateFromResponse(status, rawBody),
            }),
          );
        }
        const description = cause.reason.description ?? cause.reason._tag;
        return yield* Effect.fail(
          new opts.networkError({ message: opts.networkMessage(description) }),
        );
      }
      // SchemaError: a 200 response whose body failed schema decoding. Not a
      // transport failure, so flag `decode` to classify it as an API-response
      // problem rather than a network problem.
      return yield* Effect.fail(
        new opts.networkError({ message: opts.networkMessage(String(cause)), decode: true }),
      );
    });
}
