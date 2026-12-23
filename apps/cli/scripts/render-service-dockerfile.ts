// Renders apps/cli/src/shared/services/Dockerfile from Dockerfile.template beside it. The template
// holds the comments, the images pinned by hand or by Dependabot, and an untagged
// `FROM <repository> AS <alias>` line per slim-capable alias, whose tag comes from the
// `upstreamImage` of that service's pin in the stack catalog
// (packages/stack/src/artifact-pins.json).
//
//   bun apps/cli/scripts/render-service-dockerfile.ts          # writes the file
//   bun apps/cli/scripts/render-service-dockerfile.ts --check  # fails on drift, writes nothing
//
// `render-service-dockerfile.unit.test.ts` fails when the committed Dockerfile differs from a fresh
// render.
import { fileURLToPath } from "node:url";
import {
  catalogPins,
  isOrioledbVersion,
  type ArtifactPin,
} from "@supabase/stack/internal/artifacts";
import { Console, Data, Effect } from "effect";

// Resolved from this module's own URL, so both the CLI invocation (cwd = repo root) and the
// vitest unit test (cwd = apps/cli) read the same files.
export const TS_DOCKERFILE_PATH = fileURLToPath(
  new URL("../src/shared/services/Dockerfile", import.meta.url),
);

export const TS_DOCKERFILE_TEMPLATE_PATH = `${TS_DOCKERFILE_PATH}.template`;

type CatalogEntry = ReturnType<typeof catalogPins>[number];

/**
 * Dockerfile repository overrides, for the one documented exception to the repository rule
 * below. Keep this list to that exception; add a reason alongside any addition.
 */
const REPOSITORY_OVERRIDES: Readonly<Record<string, string>> = {
  // slim-services mirrors ghcr.io/imgproxy/imgproxy (its `upstreamImage`), but the Dockerfile —
  // and `mirror-template-images.yml` and the docker.io registry rewrite — keep darthsim/imgproxy,
  // which carries the same tags on Docker Hub.
  imgproxy: "darthsim/imgproxy",
};

/**
 * The image the rendered Dockerfile pulls for `service` when its catalog pin is `upstreamImage`:
 * `upstreamImage` itself, or its tag on the `REPOSITORY_OVERRIDES` repository.
 */
export function dockerfileImageFor(service: string, upstreamImage: string): string {
  for (const [alias, spec] of SLIM_ALIAS_SPECS) {
    const override = REPOSITORY_OVERRIDES[alias];
    if (spec.sourceService === service && override !== undefined) {
      return `${override}:${tagOf(upstreamImage)}`;
    }
  }
  return upstreamImage;
}

interface SlimAliasSpec {
  readonly sourceService: string;
  /**
   * Selects the catalog's default pin (every alias but `pg15`) or its lone additional stock pin;
   * OrioleDB pins have no Dockerfile alias.
   */
  readonly wantDefault: boolean;
}

/** Every slim-capable Dockerfile alias, mapped to the catalog pin it tracks. */
const SLIM_ALIAS_SPECS: ReadonlyMap<string, SlimAliasSpec> = new Map([
  ["pg", { sourceService: "postgres", wantDefault: true }],
  ["pg15", { sourceService: "postgres", wantDefault: false }],
  ["mailpit", { sourceService: "mailpit", wantDefault: true }],
  ["postgrest", { sourceService: "postgrest", wantDefault: true }],
  ["pgmeta", { sourceService: "pgmeta", wantDefault: true }],
  ["studio", { sourceService: "studio", wantDefault: true }],
  ["imgproxy", { sourceService: "imgproxy", wantDefault: true }],
  ["edgeruntime", { sourceService: "edge-runtime", wantDefault: true }],
  ["vector", { sourceService: "vector", wantDefault: true }],
  ["supavisor", { sourceService: "pooler", wantDefault: true }],
  ["gotrue", { sourceService: "auth", wantDefault: true }],
  ["realtime", { sourceService: "realtime", wantDefault: true }],
  ["storage", { sourceService: "storage", wantDefault: true }],
  ["logflare", { sourceService: "analytics", wantDefault: true }],
]);

function selectPin(
  alias: string,
  spec: SlimAliasSpec,
  pins: ReadonlyArray<CatalogEntry>,
): ArtifactPin {
  const candidates = pins.filter(
    (entry) =>
      entry.sourceService === spec.sourceService &&
      entry.isDefault === spec.wantDefault &&
      !isOrioledbVersion(entry.pin.upstreamVersion),
  );
  if (candidates.length !== 1) {
    throw new Error(
      `expected exactly one ${spec.wantDefault ? "default" : "additional"} catalog pin for ` +
        `'${spec.sourceService}' (alias '${alias}'), found ${candidates.length}`,
    );
  }
  return candidates[0]!.pin;
}

function tagOf(upstreamImage: string): string {
  const sep = upstreamImage.lastIndexOf(":");
  if (sep === -1) throw new Error(`upstreamImage has no tag: ${upstreamImage}`);
  return upstreamImage.slice(sep + 1);
}

function repositoryOf(upstreamImage: string): string {
  const sep = upstreamImage.lastIndexOf(":");
  if (sep === -1) throw new Error(`upstreamImage has no tag: ${upstreamImage}`);
  return upstreamImage.slice(0, sep);
}

/** Matches a `FROM <repository>[:<tag>] AS <alias>` line, keeping every other byte for reuse. */
const FROM_LINE = /^(FROM\s+)([^:\s]+)(:\S+)?(\s+AS\s+)([^\s#]+)(.*)$/i;

/**
 * Fills the tag of every untagged `FROM ... AS <alias>` line of `template` from the catalog pin's
 * `upstreamImage`, whose repository the line must match (except for `REPOSITORY_OVERRIDES`). Every
 * other line passes through untouched. A slim-capable alias with a tagged line or no line is an
 * error, and so is an untagged line for any other alias.
 */
export function renderDockerfile(template: string): string {
  const pins = catalogPins();
  const seen = new Set<string>();

  const lines = template.split("\n").map((line) => {
    const match = FROM_LINE.exec(line);
    if (match === null) return line;
    const [, fromKeyword, repository, tag, asKeyword, alias, rest] = match as unknown as [
      string,
      string,
      string,
      string | undefined,
      string,
      string,
      string,
    ];
    const spec = SLIM_ALIAS_SPECS.get(alias);
    if (spec === undefined) {
      if (tag !== undefined) return line;
      throw new Error(`'${alias}' has no slim pin, so its template line needs a tag`);
    }
    if (tag !== undefined) {
      throw new Error(
        `'${alias}' gets its tag from the catalog; remove '${tag}' from the template`,
      );
    }
    seen.add(alias);

    const pin = selectPin(alias, spec, pins);
    const pinRepository = repositoryOf(pin.upstreamImage);
    const override = REPOSITORY_OVERRIDES[alias];
    if (override === undefined) {
      if (repository !== pinRepository) {
        throw new Error(
          `${alias}'s template repository '${repository}' no longer matches the catalog's ` +
            `'${pinRepository}'. If this is intentional, add '${alias}' to REPOSITORY_OVERRIDES with a reason.`,
        );
      }
    } else if (repository !== override) {
      throw new Error(
        `${alias}'s template repository '${repository}' no longer matches its ` +
          `REPOSITORY_OVERRIDES entry '${override}'. Update the override if this is intentional.`,
      );
    }

    return `${fromKeyword}${repository}:${tagOf(pin.upstreamImage)}${asKeyword}${alias}${rest}`;
  });

  for (const alias of SLIM_ALIAS_SPECS.keys()) {
    if (!seen.has(alias)) {
      throw new Error(
        `no template line for slim-capable alias '${alias}'; its tag comes from the catalog`,
      );
    }
  }

  return lines.join("\n");
}

class RenderStepFailed extends Data.TaggedError("RenderStepFailed")<{ readonly cause: unknown }> {}

const step = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new RenderStepFailed({ cause }) });

const main = Effect.fnUntraced(function* (argv: ReadonlyArray<string>) {
  const check = argv.includes("--check");
  const template = yield* step(() => Bun.file(TS_DOCKERFILE_TEMPLATE_PATH).text());
  const rendered = yield* Effect.try({
    try: () => renderDockerfile(template),
    catch: (cause) => new RenderStepFailed({ cause }),
  });

  if (check) {
    const current = yield* step(() => Bun.file(TS_DOCKERFILE_PATH).text());
    if (current !== rendered) {
      yield* Console.log(
        `::error ::${TS_DOCKERFILE_PATH} has drifted from its template or the slim pins. Run ` +
          "`bun apps/cli/scripts/render-service-dockerfile.ts` and commit the result.",
      );
      return yield* Effect.sync(() => process.exit(1));
    }
    yield* Console.log("The Dockerfile matches its template and the catalog.");
    return;
  }

  yield* step(() => Bun.write(TS_DOCKERFILE_PATH, rendered));
  yield* Console.log(`Regenerated ${TS_DOCKERFILE_PATH} from its template.`);
});

if (import.meta.main) {
  await Effect.runPromise(
    main(process.argv.slice(2)).pipe(
      Effect.catch(({ cause }) =>
        Console.log(`::error ::${cause instanceof Error ? cause.message : String(cause)}`).pipe(
          Effect.andThen(Effect.sync(() => process.exit(1))),
        ),
      ),
    ),
  );
}
