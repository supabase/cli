import { Data, Effect, Equal, Order, Predicate, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  actionability,
  ErrorActionabilityId,
  type CliErrorActionabilityDeclaration,
} from "../telemetry/error-actionability.ts";
import { escapeControlCharacters } from "../output/escape-control-characters.ts";

const remoteJwksTimeoutMs = 10_000;

/**
 * Structural JWK shape shared by the two in-tree JWK types (`command-internal/local-jwt.ts`'s
 * `Jwk` and `shared/functions/serve.ts`'s `SigningKeyJwk`), so either can be passed to
 * {@link toPublicJwk} without conversion. Defined locally since `shared/` cannot import from
 * the command tree.
 */
export interface JwkLike {
  readonly kty: string;
  readonly kid?: string;
  readonly use?: string;
  readonly key_ops?: ReadonlyArray<string>;
  readonly alg?: string;
  readonly ext?: boolean;
  readonly n?: string;
  readonly e?: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
}

/**
 * Filters `key_ops` down to `"verify"` entries, returning `undefined` — never `[]` — when none
 * remain, so the published JWK omits the field instead of serializing an empty array. A plain
 * `.filter(...)` doesn't do this: it only returns `undefined` when `key_ops` itself was already
 * `undefined`.
 */
function publicKeyOps(
  keyOps: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  const verifyOps = keyOps?.filter((operation) => operation === "verify");
  return verifyOps !== undefined && verifyOps.length > 0 ? verifyOps : undefined;
}

/**
 * Strips private key material (`d`/`p`/`q`/`dp`/`dq`/`qi`) from a signing key before it's
 * published in a JWKS, and filters `key_ops` down to `"verify"` entries only. Field order in
 * the returned object is fixed (`kty, kid, use, key_ops, alg, ext, n, e` for RSA / `..., crv,
 * x, y` for EC) since `JSON.stringify` serializes keys in declaration order and that order is
 * part of the published output's byte contract.
 */
export function toPublicJwk(key: JwkLike): JwkLike {
  if (key.kty === "RSA") {
    return {
      kty: "RSA",
      kid: key.kid,
      use: key.use,
      key_ops: publicKeyOps(key.key_ops),
      alg: key.alg,
      ext: key.ext,
      n: key.n,
      e: key.e,
    };
  }

  return {
    kty: "EC",
    kid: key.kid,
    use: key.use,
    key_ops: publicKeyOps(key.key_ops),
    alg: key.alg,
    ext: key.ext,
    crv: key.crv,
    x: key.x,
    y: key.y,
  };
}

/**
 * One `[auth.third_party.<provider>]` section, structurally matching `@supabase/config`'s
 * `CliConfig["auth"]["third_party"]` so both `shared/functions/serve.ts`'s resolved auth
 * config and `command-internal/local-config-values.ts`'s env-override-resolved object satisfy
 * this shape without conversion.
 */
export interface ThirdPartyProvidersLike {
  readonly firebase: { readonly enabled: boolean; readonly project_id?: string };
  readonly auth0: {
    readonly enabled: boolean;
    readonly tenant?: string;
    readonly tenant_region?: string;
  };
  readonly aws_cognito: {
    readonly enabled: boolean;
    readonly user_pool_id?: string;
    readonly user_pool_region?: string;
  };
  readonly clerk: { readonly enabled: boolean; readonly domain?: string };
  readonly workos: { readonly enabled: boolean; readonly issuer_url?: string };
  readonly custom?: Readonly<
    Record<string, { readonly enabled: boolean; readonly issuer_url?: string }>
  >;
}

/** One issuer whose remote signing keys are published, named by the config table declaring it. */
export interface RemoteJwksSource {
  readonly configPath: string;
  readonly issuerUrl: string;
}

const customConfigPath = (name: string) => `auth.third_party.custom.${name}`;

/** Whether `value` can serve as an OIDC discovery base: an absolute http(s) URL with no credentials, query or fragment. */
export function isIssuerUrl(value: string): boolean {
  if (/[\s\p{Cc}?#\\]/u.test(value)) return false;
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
  );
}

/** The config error for a custom issuer URL that {@link isIssuerUrl} rejects. */
export const invalidCustomIssuerUrlMessage = (name: string) =>
  `Invalid config: ${customConfigPath(name)}.issuer_url must be an absolute http or https URL without credentials, a query or a fragment.`;

const clerkDomainPattern = /^(clerk([.][a-z0-9-]+){2,}|([a-z0-9-]+[.])+clerk[.]accounts[.]dev)$/;

function namedIssuerUrl(thirdParty: ThirdPartyProvidersLike): string | undefined {
  const enabledProviders = [
    thirdParty.firebase.enabled ? "firebase" : undefined,
    thirdParty.auth0.enabled ? "auth0" : undefined,
    thirdParty.aws_cognito.enabled ? "aws_cognito" : undefined,
    thirdParty.clerk.enabled ? "clerk" : undefined,
    thirdParty.workos.enabled ? "workos" : undefined,
  ].filter((value): value is NonNullable<typeof value> => value !== undefined);

  if (enabledProviders.length > 1) {
    throw new Error(
      "Invalid config: Only one third_party provider allowed to be enabled at a time.",
    );
  }

  if (thirdParty.firebase.enabled) {
    if ((thirdParty.firebase.project_id ?? "").length === 0) {
      throw new Error(
        "Invalid config: auth.third_party.firebase is enabled but without a project_id.",
      );
    }
    return `https://securetoken.google.com/${thirdParty.firebase.project_id}`;
  }

  if (thirdParty.auth0.enabled) {
    if ((thirdParty.auth0.tenant ?? "").length === 0) {
      throw new Error("Invalid config: auth.third_party.auth0 is enabled but without a tenant.");
    }
    return thirdParty.auth0.tenant_region
      ? `https://${thirdParty.auth0.tenant}.${thirdParty.auth0.tenant_region}.auth0.com`
      : `https://${thirdParty.auth0.tenant}.auth0.com`;
  }

  if (thirdParty.aws_cognito.enabled) {
    if ((thirdParty.aws_cognito.user_pool_id ?? "").length === 0) {
      throw new Error(
        "Invalid config: auth.third_party.cognito is enabled but without a user_pool_id.",
      );
    }
    if (
      thirdParty.aws_cognito.user_pool_region === undefined ||
      thirdParty.aws_cognito.user_pool_region.length === 0
    ) {
      throw new Error(
        "Invalid config: auth.third_party.cognito is enabled but without a user_pool_region.",
      );
    }
    return `https://cognito-idp.${thirdParty.aws_cognito.user_pool_region}.amazonaws.com/${thirdParty.aws_cognito.user_pool_id}`;
  }

  if (thirdParty.clerk.enabled) {
    const domain = thirdParty.clerk.domain;
    if (domain === undefined || domain.length === 0) {
      throw new Error("Invalid config: auth.third_party.clerk is enabled but without a domain.");
    }
    if (!clerkDomainPattern.test(domain)) {
      throw new Error(
        "Invalid config: auth.third_party.clerk has invalid domain, it usually is like clerk.example.com or example.clerk.accounts.dev. Check https://clerk.com/setup/supabase on how to find the correct value.",
      );
    }
    return `https://${domain}`;
  }

  if (thirdParty.workos.enabled) {
    if ((thirdParty.workos.issuer_url ?? "").length === 0) {
      throw new Error(
        "Invalid config: auth.third_party.workos is enabled but without a issuer_url.",
      );
    }
    return thirdParty.workos.issuer_url;
  }

  return undefined;
}

const enabledCustomEntries = (thirdParty: ThirdPartyProvidersLike) =>
  Object.entries(thirdParty.custom ?? {})
    .filter(([, entry]) => entry.enabled)
    .sort(([left], [right]) => Order.String(left, right));

const namedSource = (thirdParty: ThirdPartyProvidersLike, issuerUrl: string | undefined) => {
  const provider = (["firebase", "auth0", "aws_cognito", "clerk", "workos"] as const).find(
    (name) => thirdParty[name].enabled,
  );
  return provider === undefined || issuerUrl === undefined || issuerUrl.length === 0
    ? []
    : [{ configPath: `auth.third_party.${provider}`, issuerUrl }];
};

/**
 * Rejects more than one enabled named provider and validates the enabled provider's required
 * field(s) and every enabled custom issuer, then lists the issuers to fetch keys from: the named
 * provider first, then custom issuers by name. Throws a plain `Error` with the established
 * message text on a validation failure.
 */
export function resolveThirdPartyIssuers(
  thirdParty: ThirdPartyProvidersLike,
): ReadonlyArray<RemoteJwksSource> {
  const named = namedSource(thirdParty, namedIssuerUrl(thirdParty));
  const custom = enabledCustomEntries(thirdParty).map(([name, entry]) => {
    const issuerUrl = entry.issuer_url ?? "";
    if (issuerUrl.length === 0) {
      throw new Error(
        `Invalid config: ${customConfigPath(name)} is enabled but without an issuer_url.`,
      );
    }
    if (!isIssuerUrl(issuerUrl)) throw new Error(invalidCustomIssuerUrlMessage(name));
    return { configPath: customConfigPath(name), issuerUrl };
  });
  return [...named, ...custom];
}

/**
 * Builds the OIDC issuer URL for whichever named provider is enabled, with no validation: the
 * first enabled provider (firebase, auth0, aws_cognito, clerk, workos, in that order) wins, and a
 * missing required field produces a URL with an empty segment (or `undefined` for workos) rather
 * than throwing.
 */
function namedIssuerUrlUnchecked(thirdParty: ThirdPartyProvidersLike): string | undefined {
  if (thirdParty.firebase.enabled) {
    return `https://securetoken.google.com/${thirdParty.firebase.project_id ?? ""}`;
  }
  if (thirdParty.auth0.enabled) {
    return thirdParty.auth0.tenant_region
      ? `https://${thirdParty.auth0.tenant ?? ""}.${thirdParty.auth0.tenant_region}.auth0.com`
      : `https://${thirdParty.auth0.tenant ?? ""}.auth0.com`;
  }
  if (thirdParty.aws_cognito.enabled) {
    return `https://cognito-idp.${thirdParty.aws_cognito.user_pool_region ?? ""}.amazonaws.com/${thirdParty.aws_cognito.user_pool_id ?? ""}`;
  }
  if (thirdParty.clerk.enabled) {
    return `https://${thirdParty.clerk.domain ?? ""}`;
  }
  if (thirdParty.workos.enabled) {
    return thirdParty.workos.issuer_url;
  }
  return undefined;
}

/**
 * Lists the issuers {@link resolveThirdPartyIssuers} would, without throwing: the first enabled
 * named provider unvalidated, then every enabled custom issuer whose URL {@link isIssuerUrl}
 * accepts. Used where those checks don't apply, such as while Auth is disabled.
 */
export function thirdPartyIssuersUnchecked(
  thirdParty: ThirdPartyProvidersLike,
): ReadonlyArray<RemoteJwksSource> {
  return [
    ...namedSource(thirdParty, namedIssuerUrlUnchecked(thirdParty)),
    ...enabledCustomEntries(thirdParty).flatMap(([name, entry]) =>
      entry.issuer_url !== undefined && isIssuerUrl(entry.issuer_url)
        ? [{ configPath: customConfigPath(name), issuerUrl: entry.issuer_url }]
        : [],
    ),
  ];
}

/** Failure to discover or retrieve a provider's public signing keys. */
class RemoteJwksError extends Data.TaggedError("RemoteJwksError")<{
  readonly message: string;
  readonly reason: "network" | "response" | "timeout";
  readonly cause?: unknown;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.reason === "response" ? actionability.apiStatus : actionability.externalNetwork;
  }
}

/** Two issuers publish a signing key with the same `kid`, so a verifier cannot tell them apart. */
export class RemoteJwksKidCollisionError extends Data.TaggedError("RemoteJwksKidCollisionError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

const discoverySchema = Schema.Struct({ jwks_uri: Schema.NonEmptyString });
const jwksSchema = Schema.Struct({ keys: Schema.NonEmptyArray(Schema.Unknown) });

const readRemoteDocument = Effect.fnUntraced(function* <A>(
  url: string,
  schema: Schema.Decoder<A>,
  invalidMessage: string,
) {
  return yield* Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client.get(url).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteJwksError({
            message: `Failed to fetch ${url}`,
            reason: "network",
            cause,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new RemoteJwksError({ message: `Failed to fetch ${url}`, reason: "response" });
    }
    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteJwksError({
            message: invalidMessage,
            reason: "response",
            cause,
          }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: remoteJwksTimeoutMs,
      orElse: () =>
        Effect.fail(
          new RemoteJwksError({
            message: `Timed out fetching ${url}`,
            reason: "timeout",
          }),
        ),
    }),
  );
});

/** Resolves remote signing keys through OIDC discovery, bounding each complete response read. */
export const resolveRemoteJwks = Effect.fnUntraced(function* (issuerUrl: string) {
  /* OIDC Discovery 1.0 §4: drop the issuer's trailing slashes before appending the well-known path. */
  const discoveryUrl = `${issuerUrl.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  const discovery = yield* readRemoteDocument(
    discoveryUrl,
    discoverySchema,
    `auth.third_party: OIDC configuration at URL "${discoveryUrl}" does not expose a jwks_uri property`,
  );
  const jwks = yield* readRemoteDocument(
    discovery.jwks_uri,
    jwksSchema,
    `auth.third_party: JWKS at URL "${discovery.jwks_uri}" as discovered from "${discoveryUrl}" does not contain any JWK keys`,
  );
  return jwks.keys;
});

const keyId = (key: unknown): string | undefined =>
  Predicate.hasProperty(key, "kid") && typeof key.kid === "string" && key.kid.length > 0
    ? key.kid
    : undefined;

/** Whether `source` is an `auth.third_party.custom.<name>` issuer rather than a named provider. */
export const isCustomSource = (source: RemoteJwksSource) =>
  source.configPath.startsWith(customConfigPath(""));

/**
 * The warning a serve path prints for a source whose keys it skipped. Named providers keep their
 * established text.
 */
export const skippedRemoteJwksWarning = (
  error: { readonly message: string },
  source: RemoteJwksSource,
) =>
  `Unable to refresh third-party JWKS: ${escapeControlCharacters(error.message)}. ${isCustomSource(source) ? "Skipping that issuer's signing keys" : "Using local signing keys"}.\n`;

const fetchSourceKeys = (source: RemoteJwksSource) =>
  resolveRemoteJwks(source.issuerUrl).pipe(
    /* Functions rejects a whole JWKS holding a non-object entry, so a custom issuer serving one fails alone. */
    Effect.filterOrFail(
      (keys) => !isCustomSource(source) || keys.every(Predicate.isObject),
      () =>
        new RemoteJwksError({
          message: `JWKS of issuer "${source.issuerUrl}" contains a key that is not a JSON object`,
          reason: "response",
        }),
    ),
    /* Named providers keep their established failure messages; startup prints a custom one as is. */
    Effect.mapError((error) =>
      isCustomSource(source)
        ? new RemoteJwksError({
            message: `${source.configPath}: ${escapeControlCharacters(error.message.replace(/^auth\.third_party: /, ""))}`,
            reason: error.reason,
            cause: error.cause,
          })
        : error,
    ),
  );

const mergeSourceKeys = Effect.fn("Auth.resolveRemoteJwksSources")(function* <E, R>(
  sources: ReadonlyArray<RemoteJwksSource>,
  fetchKeys: (source: RemoteJwksSource) => Effect.Effect<ReadonlyArray<unknown>, E, R>,
) {
  yield* Effect.annotateCurrentSpan("auth.jwks.sources", sources.length);
  const fetched = yield* Effect.forEach(
    sources,
    (source) => fetchKeys(source).pipe(Effect.map((keys) => ({ source, keys }))),
    { concurrency: 4 },
  );
  /* One pass groups each kid's keys and notes the first other issuer that publishes it. */
  const published = new Map<
    string,
    {
      readonly configPath: string;
      otherConfigPath: string | undefined;
      readonly entries: Array<{ readonly configPath: string; readonly key: unknown }>;
    }
  >();
  for (const { source, keys: sourceKeys } of fetched) {
    for (const key of sourceKeys) {
      const kid = keyId(key);
      if (kid === undefined) continue;
      const entry = { configPath: source.configPath, key };
      const group = published.get(kid);
      if (group === undefined) {
        published.set(kid, {
          configPath: source.configPath,
          otherConfigPath: undefined,
          entries: [entry],
        });
      } else {
        group.entries.push(entry);
        if (group.otherConfigPath === undefined && source.configPath !== group.configPath) {
          group.otherConfigPath = source.configPath;
        }
      }
    }
  }
  /*
   * A kid one issuer owns is kept as is. A shared kid must carry one key, so every copy is checked
   * against the first; an identical copy cannot mask a different key.
   */
  const shared = new Set<string>();
  for (const [kid, { configPath, otherConfigPath, entries }] of published) {
    if (otherConfigPath === undefined) continue;
    const representative = entries[0]?.key;
    const conflict = entries.find((entry) => !Equal.equals(entry.key, representative));
    if (conflict !== undefined) {
      return yield* new RemoteJwksKidCollisionError({
        message: `Invalid config: ${configPath} and ${conflict.configPath === configPath ? otherConfigPath : conflict.configPath} both publish a signing key with kid "${escapeControlCharacters(kid)}". Disable one of them.`,
      });
    }
    shared.add(kid);
  }
  /* Two matching keys under one kid still break the verifier, so a shared kid is emitted once. */
  const emitted = new Set<string>();
  const keys = fetched.flatMap(({ keys: sourceKeys }) =>
    sourceKeys.filter((key) => {
      const kid = keyId(key);
      if (kid === undefined || !shared.has(kid)) return true;
      if (emitted.has(kid)) return false;
      emitted.add(kid);
      return true;
    }),
  );
  yield* Effect.annotateCurrentSpan("auth.jwks.keys", keys.length);
  return keys;
});

/**
 * Fetches every source's signing keys, at most four at a time, and returns them in source order.
 * A custom issuer's failure names its config table. A `kid` two sources publish with different
 * keys fails; an identical copy is kept once. With `onFetchFailure`, a source whose keys cannot be
 * fetched is reported to it and contributes no keys instead of failing the batch.
 */
export function resolveRemoteJwksSources(
  sources: ReadonlyArray<RemoteJwksSource>,
): Effect.Effect<
  ReadonlyArray<unknown>,
  RemoteJwksError | RemoteJwksKidCollisionError,
  HttpClient.HttpClient
>;
export function resolveRemoteJwksSources<R>(
  sources: ReadonlyArray<RemoteJwksSource>,
  onFetchFailure: (
    error: RemoteJwksError,
    source: RemoteJwksSource,
  ) => Effect.Effect<void, never, R>,
): Effect.Effect<ReadonlyArray<unknown>, RemoteJwksKidCollisionError, HttpClient.HttpClient | R>;
export function resolveRemoteJwksSources<R>(
  sources: ReadonlyArray<RemoteJwksSource>,
  onFetchFailure?: (
    error: RemoteJwksError,
    source: RemoteJwksSource,
  ) => Effect.Effect<void, never, R>,
): Effect.Effect<
  ReadonlyArray<unknown>,
  RemoteJwksError | RemoteJwksKidCollisionError,
  HttpClient.HttpClient | R
> {
  return onFetchFailure === undefined
    ? mergeSourceKeys(sources, fetchSourceKeys)
    : mergeSourceKeys(sources, (source) =>
        fetchSourceKeys(source).pipe(
          Effect.catchTag("RemoteJwksError", (error) =>
            onFetchFailure(error, source).pipe(Effect.as([])),
          ),
        ),
      );
}
