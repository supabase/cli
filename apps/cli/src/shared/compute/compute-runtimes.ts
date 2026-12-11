/**
 * Runtime, size, and exposure are the CLI's own small closed sets, not the API's: the Compute API
 * takes `spec.size` as one opaque string (`2gb-1vcpu`) and `spec.exposure` as an unconstrained
 * string, so the CLI offers exactly the sizes that exist and derives vCPU count from memory rather
 * than letting the two be picked independently.
 */

/**
 * A compute's runtime: its own Dockerfile, or one of the catalog base images, kept in sync with
 * `./stacks/` — a runtime offered here with no starter files there scaffolds an empty compute,
 * which `compute-stacks.macro.ts` refuses at build time.
 */
export const COMPUTE_RUNTIMES = ["dockerfile", "node", "deno"] as const;

export type ComputeRuntime = (typeof COMPUTE_RUNTIMES)[number];

/**
 * Starter directories in `./stacks/` that are not a runtime: each scaffolds a compute with a
 * purpose-built entrypoint on top of one of the runtimes, rather than being offered by `--runtime`.
 * Kept in sync with `./stacks/` by `compute-stacks.macro.ts`, like {@link COMPUTE_RUNTIMES}.
 */
export const COMPUTE_TEMPLATES = ["functions-gateway"] as const;

export type ComputeTemplate = (typeof COMPUTE_TEMPLATES)[number];

/**
 * The runtime `new` pre-selects and the classifier falls back to for an unrecognized directory.
 * Deno, since it's the runtime the rest of the CLI's function tooling assumes.
 */
export const DEFAULT_COMPUTE_RUNTIME: ComputeRuntime = "deno";

function isComputeRuntime(value: string): value is ComputeRuntime {
  return COMPUTE_RUNTIMES.some((runtime) => runtime === value);
}

/**
 * Parses a config-file `[compute.<name>] runtime` value case-insensitively (hand-written casing
 * like `Runtime = "Node"` should still mean `node`). Not used for `--runtime`, which validates
 * through a `Flag.Literals` over the same catalog instead.
 */
export function parseComputeRuntime(value: string): ComputeRuntime | undefined {
  const canonical = value.trim().toLowerCase();
  return isComputeRuntime(canonical) ? canonical : undefined;
}

/** One-line description of each runtime, for `--runtime`'s prompt and help. */
export const COMPUTE_RUNTIME_DESCRIPTIONS: Record<ComputeRuntime, string> = {
  dockerfile: "Build the directory's own Dockerfile; it serves plain HTTP on $PORT.",
  node: "Node.js catalog runtime (Web-standard fetch handler).",
  deno: "Deno catalog runtime (Web-standard fetch handler).",
};

/**
 * The `[compute.<name>] exclude` patterns `new` records for each runtime, read the way
 * `.gitignore` reads them (see `./compute-exclude.ts`).
 *
 * Written into `config.toml` at scaffold time rather than applied silently at `push` time, so
 * the list is visible, editable, and the same on every machine — a built-in default nobody
 * could see would be a second, invisible source of truth for what ships. `push` therefore
 * excludes nothing a project did not ask for, including for a compute scaffolded by an older
 * CLI.
 *
 * Every runtime keeps environment files and version-control metadata out: both are secrets or
 * noise in an image whose context is uploaded to the platform, whichever runtime builds it.
 * Beyond that the lists diverge by how each runtime resolves dependencies, so a runtime's own
 * entry is the only place a pattern belongs.
 */
export const COMPUTE_RUNTIME_EXCLUSIONS: Record<ComputeRuntime, ReadonlyArray<string>> = {
  // The context is the user's own build context and their `Dockerfile` decides what it copies,
  // so nothing beyond secrets and VCS metadata is assumed about its shape.
  dockerfile: [".env", ".env.*", ".git"],
  // The build resolves dependencies, so uploading a locally installed tree only ships this
  // machine's platform-specific binaries. `*.log` covers the crash logs npm and yarn drop into
  // the project root on a failed install.
  node: [".env", ".env.*", ".git", "node_modules", "*.log"],
  // Deno resolves remote dependencies into a cache outside the project, so there is no
  // installed tree here to drop; `node_modules` appears only under an opt-in `nodeModulesDir`.
  // `*.log` is kept for the same reason as above, since a Deno compute may still be installed
  // from npm.
  deno: [".env", ".env.*", ".git", "*.log"],
};

/**
 * The only instance sizes offered, denominated by memory. There is no resize — a different size
 * means a new compute, not a `push` flag.
 */
export const COMPUTE_SIZES = ["2gb", "4gb"] as const;

export type ComputeSize = (typeof COMPUTE_SIZES)[number];

/** The first available option — what `new` records when `--size` is omitted. */
export const DEFAULT_COMPUTE_SIZE: ComputeSize = "2gb";

/**
 * Instance count used when neither `--instances` nor `[compute.<name>] instances` is set. One,
 * since the API's deploy spec requires a count and an unscaled compute is a single instance.
 */
export const DEFAULT_COMPUTE_INSTANCES = 1;

function isComputeSize(value: string): value is ComputeSize {
  return COMPUTE_SIZES.some((size) => size === value);
}

/** As {@link parseComputeRuntime}, for instance sizes. */
export function parseComputeSize(value: string): ComputeSize | undefined {
  const canonical = value.trim().toLowerCase();
  return isComputeSize(canonical) ? canonical : undefined;
}

/**
 * How a compute is reached: `public` gets an internet-facing URL, `private` is reachable only
 * from inside the project. Like {@link COMPUTE_SIZES}, this closed set is the CLI's own — the
 * API's `spec.exposure` is an unconstrained string — so output renders the *accepted* exposure
 * verbatim rather than forcing it back into this enum.
 */
export const COMPUTE_EXPOSURES = ["public", "private"] as const;

export type ComputeExposure = (typeof COMPUTE_EXPOSURES)[number];

/**
 * Exposure used when neither `--exposure` nor `[compute.<name>] exposure` is set. Public, since
 * every runtime offered today serves HTTP and an unlocked-down compute is one you can call.
 */
export const DEFAULT_COMPUTE_EXPOSURE: ComputeExposure = "public";

/** One-line description of each exposure, for `--exposure`'s prompt and help. */
export const COMPUTE_EXPOSURE_DESCRIPTIONS: Record<ComputeExposure, string> = {
  public: "Reachable from the internet at the compute's own URL.",
  private: "Reachable only from inside the project; no URL is issued.",
};

function isComputeExposure(value: string): value is ComputeExposure {
  return COMPUTE_EXPOSURES.some((exposure) => exposure === value);
}

/** As {@link parseComputeRuntime}, for exposures. */
export function parseComputeExposure(value: string): ComputeExposure | undefined {
  const canonical = value.trim().toLowerCase();
  return isComputeExposure(canonical) ? canonical : undefined;
}

/**
 */
export const COMPUTE_SECRETS_SCOPE = ["all", "supabase", "none"] as const;

export const COMPUTE_SECRETS_SCOPE_ENUM = [...COMPUTE_SECRETS_SCOPE, "custom"] as const;

export type ComputeSecretsScopeEnum = (typeof COMPUTE_SECRETS_SCOPE_ENUM)[number];

export type ComputeSecretsScope = (typeof COMPUTE_SECRETS_SCOPE)[number] | string[];

/**
 */
export const DEFAULT_COMPUTE_SECRETS_SCOPE: ComputeSecretsScope = "all";

/**  */
export const COMPUTE_SECRETS_SCOPE_DESCRIPTIONS: Record<ComputeSecretsScopeEnum, string> = {
  all: "Gives access to all defined secrets",
  supabase: "Exposes only the SUPABASE_* defaults",
  none: "Hides all secrets",
  custom: "Exposes only the specified secret names",
};

function isComputeSecretScope(value: string | string[]): value is ComputeSecretsScope {
  if (typeof value === "string") {
    return COMPUTE_SECRETS_SCOPE.some((scope) => scope === value);
  }

  return Array.isArray(value) && value.every((secretName) => typeof secretName === "string");
}

/** As {@link parseComputeRuntime}, for secrets_scope. */
export function parseComputeSecretsScope(
  value: string | string[],
): ComputeSecretsScope | undefined {
  const canonical = typeof value === "string" ? value.trim().toLowerCase() : value;
  return isComputeSecretScope(canonical) ? canonical : undefined;
}

export function parseSecretsScopeCustom(secretsNames: string) {
  if (typeof secretsNames !== "string") {
    return [];
  }

  const secretsNamesArray = secretsNames
    .split(",")
    .map((name) => name.trim())
    .filter((name) => !!name);

  // Apply Set to create a distinct array with unique secret names
  return [...new Set(secretsNamesArray)];
}

export function formatSecretsScope(secretsScope: string | string[]) {
  return typeof secretsScope === "string" ? secretsScope : secretsScope.join(", ");
}

const VCPU_FOR_SIZE: Record<ComputeSize, number> = { "2gb": 1, "4gb": 2 };

/** The vCPU count that comes with `size` — not independently choosable. */
export function vcpuForSize(size: ComputeSize): number {
  return VCPU_FOR_SIZE[size];
}

/** `spec.size` as the Compute API spells it: `2gb-1vcpu`. */
export function apiSizeFor(size: ComputeSize): string {
  return `${size}-${vcpuForSize(size)}vcpu`;
}

/**
 * Formats a size for output as `2gb · 1 vCPU`, from the API's own spelling — a compute deployed at
 * a size this CLI never offered still renders verbatim instead of being forced into the local enum.
 */
export function formatApiSize(apiSize: string): string {
  const match = /^(\d+gb)-(\d+)vcpu$/.exec(apiSize.trim().toLowerCase());
  if (match === null) {
    return apiSize;
  }
  return `${match[1]} (${match[2]} vCPU)`;
}

/**
 * Compute names end up in hostnames, so they are DNS labels — the same pattern
 * the Management API validates the `:name` path parameter against.
 */
const COMPUTE_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const computeNameRequirement =
  "Use lowercase letters, digits and hyphens, starting and ending with a letter or digit.";

/**
 * `undefined` when `name` can be recorded as `[compute.<name>]`, else the reason it can't — used
 * by `new` (which writes the section) and `push` (which deploys what `new` wrote).
 */
export function validateComputeNameMessage(name: string): string | undefined {
  return COMPUTE_NAME_PATTERN.test(name) ? undefined : computeNameRequirement;
}
