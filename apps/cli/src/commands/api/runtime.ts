import { Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  type OperationEntry,
  withCondition,
} from "../../command-internal/command-permissions/model.ts";
import { withApiOperation } from "../../command-internal/api-operation.ts";
import { type CommandImpactInput, withImpact } from "../../command-internal/command-impact.ts";
import { type SearchHintsInput, withSearchHints } from "../../command-internal/search-hints.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../command-internal/management-api-runtime.layer.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { type ApiFlagLocation, apiFlag } from "./api-command-flags.ts";
import { type ApiNoun, nouns } from "./api-command-policy.ts";
import { definitionOf } from "./api-command-request.ts";
import { handle } from "./api-command.handler.ts";
import {
  DEFAULT_WAIT_TIMEOUT,
  type ApiCommandEntry,
  type ApiCommandFlag,
  type ResolvedWait,
} from "./api-command.model.ts";
import { apiCommands, apiPollTargets } from "./generated.ts";

const resolveWait = (entry: ApiCommandEntry): ResolvedWait | undefined => {
  const { wait } = entry;
  if (wait === undefined) return undefined;
  const publicRead = apiCommands.find((candidate) => candidate.operationId === wait.read);
  if (publicRead !== undefined) return { wait, readEntry: publicRead, statusEntry: publicRead };
  const hidden = apiPollTargets.find((candidate) => candidate.operationId === wait.read);
  const inspect = apiCommands.find((candidate) => candidate.operationId === hidden?.inspect);
  return hidden === undefined || inspect === undefined
    ? undefined
    : { wait, readEntry: hidden, statusEntry: inspect };
};

const flagLocation = (entry: ApiCommandEntry, flag: ApiCommandFlag): ApiFlagLocation => {
  for (const binding of entry.bindings) {
    if (binding.source === "flag" && binding.flag === flag.name) return binding.location;
  }
  return "body";
};

/** The config of a generated command: target flags, runtime flags, one flag per API field and the positional. */
const flagConfig = (entry: ApiCommandEntry, waitable: boolean) => ({
  ...projectTargetFlags(),
  ...(entry.argument === undefined
    ? {}
    : {
        argument: Argument.String(entry.argument.name).pipe(
          Argument.withDescription(entry.argument.description ?? `Set ${entry.argument.name}.`),
        ),
      }),
  ...(entry.body === undefined
    ? {}
    : {
        body: Flag.optional(
          Flag.String("body").pipe(
            Flag.withDescription(
              "Whole request body as JSON. Flags that set body fields override the matching fields.",
            ),
          ),
        ),
        file: Flag.optional(
          Flag.String("file").pipe(
            Flag.withDescription("Read the whole request body from a JSON file, or - for stdin."),
          ),
        ),
      }),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print the request instead of sending it."),
    Flag.withDefault(false),
  ),
  ...(!waitable
    ? {}
    : {
        wait: Flag.Boolean("wait").pipe(
          Flag.withDescription("Wait until the operation reaches a final status, then print it."),
          Flag.withDefault(false),
        ),
        timeout: Flag.optional(
          Flag.String("timeout").pipe(
            Flag.withDescription(
              `How long --wait polls, as a duration such as 90s or 10m (default: ${DEFAULT_WAIT_TIMEOUT}).`,
            ),
          ),
        ),
      }),
  api: Object.fromEntries(
    entry.flags.map((flag) => [
      flag.name,
      apiFlag(flag, flagLocation(entry, flag), entry.flagSearchHints?.[flag.name]),
    ]),
  ),
});

const exampleFor = (entry: ApiCommandEntry): string => {
  const required = entry.flags
    .filter((flag) => flag.required)
    .map((flag) => `--${flag.name}${flag.type === "boolean" ? "" : ` <${flag.name}>`}`);
  const positional = entry.argument === undefined ? [] : [`<${entry.argument.name}>`];
  const requiresBodyFlag = entry.bindings.some(
    (binding) =>
      binding.location === "body" &&
      binding.source === "flag" &&
      entry.flags.some((flag) => flag.required && flag.name === binding.flag),
  );
  const body = entry.body === undefined || requiresBodyFlag ? [] : ["--file <path>"];
  return ["supabase", ...entry.command, ...positional, ...required, ...body].join(" ");
};

// `--dry-run` returns before the API client exists, so the command, the poll and the cache lookup
// run only without it.
const sendsRequests = { flag: "dry-run", is: false } as const;

const permissionsOf = (entry: ApiCommandEntry, resolved: ResolvedWait | undefined) => {
  const polled = resolved?.readEntry.operationId;
  const operations: ReadonlyArray<OperationEntry> = [
    { operationId: entry.operationId, kind: "required", when: [sendsRequests] },
    ...(polled === undefined || polled === entry.operationId
      ? []
      : [
          {
            operationId: polled,
            kind: "required" as const,
            when: [sendsRequests, { flag: "wait", is: true }],
          },
        ]),
  ];
  const noApiEffectFlags = [
    ...(entry.body === undefined ? [] : ["body", "file"]),
    ...(resolved === undefined ? [] : ["timeout"]),
    ...(polled === entry.operationId ? ["wait"] : []),
    ...entry.flags.map((flag) => flag.name),
  ];
  return compose(
    { operations, noApiEffectFlags },
    projectRefPicker,
    withCondition(linkedProjectCache, sendsRequests),
    branchResolution,
  );
};

/**
 * A read-only operation reads. Any other is taken to delete data when its HTTP method is DELETE and
 * to change state otherwise; `--dry-run` only prints the request, so it reads.
 */
const impactOf = (entry: ApiCommandEntry): CommandImpactInput =>
  entry.readOnly
    ? { default: "read" }
    : {
        default: definitionOf(entry).method === "DELETE" ? "destructive" : "write",
        when: [{ flag: "dry-run", impact: "read" }],
      };

const leafOf = (entry: ApiCommandEntry) => {
  const verb = entry.command[entry.command.length - 1] ?? entry.operationId;
  const resolved = resolveWait(entry);
  const config = flagConfig(entry, resolved !== undefined);
  // Generated API request fields must not supply telemetry values.
  const { api: _generated, ...telemetryConfig } = config;
  const leaf = Command.make(verb, config).pipe(
    Command.withDescription(entry.description ?? entry.summary),
    Command.withShortDescription(`${entry.summary} (experimental)`),
    Command.withExamples([
      { command: exampleFor(entry), description: entry.summary },
      ...(entry.examples ?? []),
    ]),
    withPermissions(permissionsOf(entry, resolved)),
    Command.withHandler((flags) =>
      handle(entry, resolved, flags).pipe(
        withCommandTelemetry({
          flags,
          config: telemetryConfig,
          aliasConfig: config,
          outputFormats: GLOBAL_OUTPUT_FORMATS,
        }),
        withJsonErrorHandling,
      ),
    ),
    // `stdinLayer`: `--file -` reads the request body from piped stdin. `identityStitchLayer` is
    // shared by the lazy runtime and the post-run telemetry.
    Command.provide(
      Layer.mergeAll(
        lazyManagementApiRuntimeLayer(entry.command).pipe(Layer.provide(identityStitchLayer)),
        identityStitchLayer,
        stdinLayer,
      ),
    ),
    withTargetPolicy({ group: "hosted", consent: entry.readOnly ? "none" : "no" }),
    withImpact(impactOf(entry)),
    withApiOperation(entry.operationId),
  );
  return entry.searchHints === undefined ? leaf : leaf.pipe(withSearchHints(entry.searchHints));
};

type ApiLeaf = ReturnType<typeof leafOf>;

/** A generated group: it fails and requires what its generated leaves do. */
type ApiGroup = Command.Command<string, {}, {}, Command.Error<ApiLeaf>, Command.Services<ApiLeaf>>;

const startsWith = (command: ReadonlyArray<string>, prefix: ReadonlyArray<string>): boolean =>
  prefix.every((word, index) => command[index] === word);

const leafCache = new WeakMap<ApiCommandEntry, ApiLeaf>();

const cachedLeaf = (entry: ApiCommandEntry): ApiLeaf => {
  const cached = leafCache.get(entry);
  if (cached !== undefined) return cached;
  const leaf = leafOf(entry);
  leafCache.set(entry, leaf);
  return leaf;
};

const groupDescription = (path: ReadonlyArray<string>, noun: ApiNoun): string | undefined =>
  path.length === 1 ? noun.description : noun.groups?.[path.slice(1).join(".")];

const groupSearchHints = (
  path: ReadonlyArray<string>,
  noun: ApiNoun,
): SearchHintsInput | undefined =>
  path.length === 1 ? noun.searchHints : noun.groupSearchHints?.[path.slice(1).join(".")];

/** The group at `path`, holding the generated commands below it. */
const groupAt = (path: ReadonlyArray<string>, noun: ApiNoun): ApiGroup => {
  const name = path[path.length - 1] ?? "";
  const under = apiCommands.filter((entry) => startsWith(entry.command, path));
  const childNames = new Set(
    under.flatMap((entry) =>
      entry.command.length > path.length + 1
        ? entry.command.slice(path.length, path.length + 1)
        : [],
    ),
  );
  const leaves = under
    .filter((entry) => entry.command.length === path.length + 1)
    .map((entry) => cachedLeaf(entry));
  const groups = [...childNames].map((child) => groupAt([...path, child], noun));
  const description = `${groupDescription(path, noun) ?? name} (experimental)`;
  const group = Command.make(name).pipe(
    Command.withDescription(description),
    Command.withShortDescription(description),
    Command.withSubcommands([...leaves, ...groups]),
  );
  const searchHints = groupSearchHints(path, noun);
  return searchHints === undefined ? group : group.pipe(withSearchHints(searchHints));
};

/**
 * `handWritten` with the generated Management API commands of every enabled noun added as a new
 * group, in alphabetical position.
 */
export const withApiCommands = <const C extends ReadonlyArray<Command.Command.Any>>(
  handWritten: C,
  enabledFeatures: ReadonlyArray<string>,
): ReadonlyArray<C[number] | ApiGroup> => {
  const merged: Array<C[number] | ApiGroup> = [...handWritten];
  for (const [name, noun] of Object.entries(nouns)) {
    if (!enabledFeatures.includes(noun.experimental)) continue;
    const position = merged.findIndex((command) => command.name > name);
    merged.splice(position < 0 ? merged.length : position, 0, groupAt([name], noun));
  }
  return merged;
};
