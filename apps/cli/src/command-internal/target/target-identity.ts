import { Option } from "effect";

import type { RenderedTarget } from "../../shared/output/command-target.service.ts";
import { sanitizeInlineName } from "../http-errors.ts";
import type { CachedLinkedProject } from "../../shared/config/link-snapshot.ts";

const hostWithPort = (host: string, port: number): string =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

export const renderLocalTarget = (host: string, port: number): RenderedTarget => ({
  text: `local stack (${hostWithPort(sanitizeInlineName(host), port)})`,
  view: { name: "Local stack", id: hostWithPort(sanitizeInlineName(host), port) },
  json: { kind: "local", host, port },
});

/** Names the host and port only; the connection string's credentials never reach the banner. */
export const renderDbUrlTarget = (host: string, port: number): RenderedTarget => ({
  text: `custom Postgres (${hostWithPort(sanitizeInlineName(host), port)})`,
  view: { name: "Custom Postgres", id: hostWithPort(sanitizeInlineName(host), port) },
  json: { kind: "db-url", host, port },
});

const safeName = (name: string | undefined): string | undefined => {
  const safe = name === undefined ? "" : sanitizeInlineName(name);
  return safe.length === 0 ? undefined : safe;
};

const named = (name: string | undefined, ref: string): string => {
  const safeName = name === undefined ? "" : sanitizeInlineName(name);
  return safeName.length === 0 ? ref : `${safeName} (${ref})`;
};

const productionTarget = (ref: string, name: string | undefined): RenderedTarget => ({
  text: `project ${named(name, ref)} · production`,
  view: { name: safeName(name), id: ref, production: true },
  json: {
    kind: "linked",
    project_ref: ref,
    ...(name === undefined ? {} : { project_name: name }),
    environment: "production",
  },
});

/**
 * A linked project's identity from the link's recorded parent alone, with no API call. Only a
 * cache naming the resolved ref itself is evidence (a production project); a project that is
 * merely linked, or one the cache cannot vouch for, is shown as its ref and reported `unverified`,
 * because the cache can be stale or missing and never proves a branch. A ref that differs from
 * the linked project's own says so.
 */
export const describeLinkedTarget = (input: {
  readonly ref: string;
  readonly cache: Option.Option<CachedLinkedProject>;
  /** The name the project picker showed for `ref`. */
  readonly name?: string;
  /** The linked ref, when the caller compares against the linked project. */
  readonly linkedRef?: Option.Option<string>;
}): RenderedTarget => {
  const { ref } = input;
  const cached = Option.getOrUndefined(input.cache);
  if (cached?.ref === ref) return productionTarget(ref, cached.name);
  const differsFromLinked = Option.exists(
    input.linkedRef ?? Option.none(),
    (linked) => linked !== ref,
  );
  return {
    text: `project ${named(input.name, ref)}${differsFromLinked ? " (not the linked project)" : ""}`,
    view: {
      name: safeName(input.name),
      id: ref,
      ...(differsFromLinked ? { note: "not the linked project" } : {}),
    },
    json: {
      kind: "linked",
      project_ref: ref,
      ...(input.name === undefined ? {} : { project_name: input.name }),
      environment: "unverified",
    },
  };
};

/** The suffix of a default-local banner when linked, naming the project `--remote` would use. */
export const linkedAlternativeHint = (input: {
  readonly ref: string;
  readonly cache: Option.Option<CachedLinkedProject>;
}): string => {
  const cached = Option.getOrUndefined(input.cache);
  const name = cached?.ref === input.ref ? cached.name : undefined;
  return `default; pass --remote for ${named(name, input.ref)}`;
};

/** The `config.target_is_branch` attribute: false for the default branch, omitted when unknown. */
export const targetIsBranchAttribute = (target: {
  readonly branch?: string | undefined;
  readonly isDefault?: boolean | undefined;
}): { readonly "config.target_is_branch"?: boolean } => {
  if (target.branch === undefined || target.isDefault === true) {
    return { "config.target_is_branch": false };
  }
  return target.isDefault === undefined ? {} : { "config.target_is_branch": true };
};

/**
 * A branch resolved to its own project ref; `branch` is absent for a UUID lookup and `parentRef`
 * for anything but a name lookup. The default branch is the linked project itself, so it renders
 * as production.
 */
export const renderBranchTarget = (input: {
  readonly branch: Option.Option<string>;
  readonly ref: string;
  readonly parentRef: Option.Option<string>;
  readonly parentName?: string | undefined;
  readonly isDefault?: boolean;
}): RenderedTarget => {
  if (input.isDefault === true) return productionTarget(input.ref, input.parentName);
  const branch = Option.map(input.branch, sanitizeInlineName);
  const parentRef = Option.getOrUndefined(input.parentRef);
  const label = Option.match(branch, {
    onNone: () => `branch ${input.ref}`,
    onSome: (name) => `branch ${name} (${input.ref})`,
  });
  return {
    text:
      parentRef === undefined ? label : `project ${named(input.parentName, parentRef)} · ${label}`,
    view: {
      name: safeName(input.parentName),
      id: parentRef ?? input.ref,
      branch: Option.getOrElse(branch, () => input.ref),
      preview: true,
    },
    json: {
      kind: "linked",
      project_ref: input.ref,
      environment: "branch",
      ...(parentRef === undefined ? {} : { parent_project_ref: parentRef }),
    },
  };
};
