/**
 * The built-in profiles. {@link BUILT_IN} is the only place their names and endpoints are
 * written down: everything else imports them from here, and a list of built-in names elsewhere
 * is typed as {@link ProfileName} so it can only hold real ones.
 *
 * Commands read the loaded profile's endpoints from `CommandSettings`; profile files carry their
 * own (loaded by `loadProfile`). Lookups here by name serve callers that need a built-in's own
 * values, such as the loader itself and TLS pinning. The `?? DEFAULT_ENDPOINTS` fallbacks cover a
 * name that isn't a built-in, such as a profile file's `name:` field.
 */

interface ProfileEndpoints {
  /** Management API base URL. */
  readonly apiUrl: string;
  readonly projectHost: string;
  readonly dashboardUrl: string;
  /**
   * eTLD+1 the connection pooler hostname must belong to. Empty string means no
   * pooler-domain assertion (`supabase-local`). Used by the linked db-config resolver's MITM
   * domain check.
   */
  readonly poolerHost: string;
}

const BUILT_IN = {
  supabase: {
    apiUrl: "https://api.supabase.com",
    projectHost: "supabase.co",
    dashboardUrl: "https://supabase.com/dashboard",
    poolerHost: "supabase.com",
  },
  "supabase-staging": {
    apiUrl: "https://api.supabase.green",
    projectHost: "supabase.red",
    dashboardUrl: "https://supabase.green/dashboard",
    poolerHost: "supabase.green",
  },
  "supabase-local": {
    apiUrl: "http://localhost:8080",
    projectHost: "supabase.red",
    dashboardUrl: "http://localhost:8082",
    poolerHost: "",
  },
  snap: {
    apiUrl: "https://cloudapi.snap.com",
    projectHost: "snapcloud.dev",
    dashboardUrl: "https://cloud.snap.com/dashboard",
    poolerHost: "snapcloud.co",
  },
} as const satisfies Readonly<Record<string, ProfileEndpoints>>;

/** A built-in profile name. */
export type ProfileName = keyof typeof BUILT_IN;

/** The profile used when none is picked. */
export const DEFAULT_PROFILE = "supabase" satisfies ProfileName;

/** Built-in profile names, in display order. */
export const BUILTIN_PROFILE_NAMES = Object.keys(BUILT_IN) as ReadonlyArray<ProfileName>;

/**
 * Exact-match (case-sensitive) built-in profile-name guard. Callers that need
 * case-insensitive matching lower-case the candidate first (all four built-in names are
 * already lower-case).
 */
export function isBuiltinProfileName(profile: string): profile is ProfileName {
  // Own keys only: `in` would also accept names every object inherits, such as `constructor`.
  return Object.hasOwn(BUILT_IN, profile);
}

const DEFAULT_ENDPOINTS: ProfileEndpoints = BUILT_IN[DEFAULT_PROFILE];

const endpoints = (profile: string): ProfileEndpoints =>
  isBuiltinProfileName(profile) ? BUILT_IN[profile] : DEFAULT_ENDPOINTS;

export function apiUrl(profile: string): string {
  return endpoints(profile).apiUrl;
}

export function projectHost(profile: string): string {
  return endpoints(profile).projectHost;
}

export function dashboardUrl(profile: string): string {
  return endpoints(profile).dashboardUrl;
}

export function poolerHost(profile: string): string {
  return endpoints(profile).poolerHost;
}
