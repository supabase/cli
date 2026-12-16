import { isDeepStrictEqual } from "node:util";
import { inferFunctionsManifest } from "@supabase/config/effect/io";
import {
  applyConfigEdits,
  type ConfigEditOutcome,
  cliConfigFormatForPath,
  parseCliConfigDocument,
} from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path } from "effect";
import { aqua, bold } from "../../../../command-internal/colors.ts";
import { pathHasUncommittedChanges } from "../../../../command-internal/git-status.ts";
import { withProjectLease } from "../../../../command-internal/stack-lock.ts";
import { CliConfigValues } from "../../../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { emitSuccessTrailer } from "../../../../shared/cli/success-trailer.ts";
import { readComputeSection } from "../../../../shared/compute/compute-config.ts";
import { computeRootDir, resolvesInsideProject } from "../../../../shared/compute/compute-paths.ts";
import {
  COMPUTE_RUNTIME_EXCLUSIONS,
  validateComputeNameMessage,
} from "../../../../shared/compute/compute-runtimes.ts";
import {
  appendTomlSection,
  tomlKey,
  type TomlSectionValue,
} from "../../../../shared/compute/toml-section.ts";
import {
  collectLegacySourceTree,
  discoverFunctionSlugs,
  rawFunctionConfigRecord,
  resolveFunctionConfigs,
} from "../../../../shared/functions/deploy.ts";
import { Output } from "../../../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../../../shared/runtime/runtime-info.service.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import type { ComputeMigrateFunctionsFlags } from "./migrate-functions.command.ts";
import {
  ComputeMigrateFunctionsError,
  type ComputeMigrateFunctionsReason,
} from "./migrate-functions.errors.ts";

/**
 * `supabase compute migrate-functions [slug...]` — move Edge Functions from
 * `supabase/functions/` and `functions.<slug>` to `supabase/compute/` and
 * `compute.<slug>` on the functions runtime, in any config syntax; every enabled one when none is
 * named. Local only: nothing is pushed.
 *
 * Every refusal is decided before the first write. Shared files a function
 * imports from elsewhere in `supabase/functions/` are copied while other
 * functions remain there, so those keep deploying with `functions deploy`.
 * When none remains, everything left in `supabase/functions/` moves instead.
 */

interface SharedCopy {
  /** Forward-slash path relative to `supabase/functions/` and `supabase/compute/` alike. */
  readonly relative: string;
  readonly contents: Uint8Array;
}

/** A file or symlink left in `supabase/functions/` once no function remains there. */
interface RestFile {
  readonly relative: string;
  /** Already in `supabase/compute/` with the same contents, so the original is only removed. */
  readonly duplicate: boolean;
}

/** A function that stays under `supabase/functions/`, with what its deploy reads from there. */
interface RemainingFunction {
  readonly slug: string;
  readonly entrypoint: string;
  readonly importMap: string;
}

interface FunctionMigration {
  readonly slug: string;
  readonly from: string;
  readonly to: string;
  readonly entry: Readonly<Record<string, TomlSectionValue>>;
  readonly declared: boolean;
  /** Files outside `supabase/functions/` the function imports; resolved in place after the move. */
  readonly reachedOutside: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const toSlash = (pathname: string) => pathname.split("\\").join("/");

const refuse = (
  detail: string,
  suggestion: string,
  reason: ComputeMigrateFunctionsReason = "project",
) => new ComputeMigrateFunctionsError({ detail, suggestion, reason });

export const computeMigrateFunctions = Effect.fn("compute.migrateFunctions")(function* (
  flags: ComputeMigrateFunctionsFlags,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const telemetryState = yield* TelemetryState;
  const settings = yield* CommandSettings;
  const configValues = yield* CliConfigValues;
  const runtimeInfo = yield* RuntimeInfo;
  const projectRoot = settings.workdir;

  const migrate = Effect.gen(function* () {
    const supabaseDir = path.join(projectRoot, "supabase");
    const functionsDir = path.join(supabaseDir, "functions");
    const computeDir = computeRootDir(path, projectRoot);
    const show = (target: string) => toSlash(path.relative(projectRoot, target));

    const resolved = yield* configValues.load({ workdir: projectRoot, projectRef: Option.none() });
    const configPath = resolved.hasConfigFile
      ? resolved.loaded.path
      : path.join(supabaseDir, "config.toml");
    const format = cliConfigFormatForPath(configPath);
    // How a config entry is named in the file's own syntax.
    const entryRef = (table: "functions" | "compute", slug: string) =>
      format === "toml" ? `[${table}.${slug}]` : `${table}.${slug}`;

    const declaredFunctions = resolved.loaded.config.functions;
    const rawFunctions = rawFunctionConfigRecord(resolved.loaded.document);
    const configFunctions = yield* inferFunctionsManifest({
      cwd: projectRoot,
      config: resolved.loaded.config,
      search: false,
    });
    const computeSection = readComputeSection(resolved.materialized.config.compute);
    const known = yield* discoverFunctionSlugs(projectRoot, declaredFunctions);

    const bare = flags.functionNames.length === 0;
    const skipped = bare ? known.filter((slug) => configFunctions[slug]?.enabled === false) : [];
    // A bare run moves what it can: a name compute rejects is reported, not fatal.
    const incompatible = bare
      ? known.flatMap((slug) => {
          const reason = skipped.includes(slug) ? undefined : validateComputeNameMessage(slug);
          return reason === undefined ? [] : [{ slug, reason }];
        })
      : [];
    const slugs = bare
      ? known.filter(
          (slug) => !skipped.includes(slug) && !incompatible.some((entry) => entry.slug === slug),
        )
      : [...new Set(flags.functionNames)];
    if (slugs.length === 0) {
      return yield* refuse(
        known.length === 0
          ? "There are no functions in supabase/functions to migrate."
          : incompatible.length === 0
            ? `Every function in supabase/functions is disabled: ${known.join(", ")}.`
            : `No function in supabase/functions can move: ${[
                ...skipped.map((slug) => `${slug} is disabled`),
                ...incompatible.map((entry) => `"${entry.slug}" can't be a compute name`),
              ].join("; ")}.`,
        known.length === 0
          ? "Create one with `supabase functions new`."
          : "Enable or rename the ones to run on compute, then retry.",
      );
    }
    for (const slug of slugs) {
      if (computeSection.compute[slug] !== undefined) {
        return yield* refuse(
          `${entryRef("compute", slug)} is already configured in ${show(configPath)}.`,
          known.includes(slug)
            ? `Remove ${entryRef("compute", slug)} first, or leave "${slug}" under Functions.`
            : `"${slug}" is already migrated. Deploy it with \`supabase compute push ${slug}\`.`,
          known.includes(slug) ? "config" : "arguments",
        );
      }
      if (!known.includes(slug)) {
        return yield* refuse(
          `There is no function "${slug}" in supabase/functions or ${show(configPath)}.`,
          known.length === 0
            ? "Create one with `supabase functions new`."
            : `Functions found: ${known.join(", ")}.`,
          "arguments",
        );
      }
      if (configFunctions[slug]?.enabled === false) {
        return yield* refuse(
          `"${slug}" is disabled with enabled = false under ${entryRef("functions", slug)}.`,
          "Enable it first if you want to run it on compute.",
          "config",
        );
      }
      const invalidName = validateComputeNameMessage(slug);
      if (invalidName !== undefined) {
        return yield* refuse(
          `"${slug}" can't be a compute name: ${invalidName}`,
          "Rename the function first, or move it by hand under a valid compute name.",
        );
      }
      if (!(yield* resolvesInsideProject(projectRoot, path.join(computeDir, slug)))) {
        return yield* refuse(
          `${show(path.join(computeDir, slug))} resolves outside the project.`,
          "supabase/compute, or a directory above it, is a symlink leading outside the project. Replace it with a real directory, then retry.",
        );
      }
      if (yield* fs.exists(path.join(computeDir, slug))) {
        return yield* refuse(
          `${show(path.join(computeDir, slug))} already exists.`,
          `Remove it first, or leave "${slug}" under Functions.`,
        );
      }
      const folder = yield* fs.stat(path.join(functionsDir, slug)).pipe(Effect.option);
      if (Option.isNone(folder) || folder.value.type !== "Directory") {
        return yield* refuse(
          `"${slug}" has no folder at supabase/functions/${slug}, so there is nothing to move.`,
          `Move it by hand, or put its code in supabase/functions/${slug}.`,
        );
      }
    }

    for (const target of [functionsDir, configPath]) {
      if (!(yield* resolvesInsideProject(projectRoot, target))) {
        return yield* refuse(
          `${show(target)} resolves outside the project.`,
          `Replace the symlink at ${show(target)}, or above it, with a real file or directory, then retry.`,
        );
      }
    }

    // Whether the undo hint can lean on git: every path it names was clean before the move.
    let inGit = false;
    if (!flags.dryRun) {
      const touched = [functionsDir, configPath];
      if (yield* fs.exists(computeDir)) {
        touched.push(computeDir);
      }
      inGit = true;
      for (const target of touched) {
        const changed = yield* pathHasUncommittedChanges(target);
        if (Option.isNone(changed)) {
          inGit = false;
        } else if (changed.value) {
          return yield* refuse(
            `${show(target)} has uncommitted changes.`,
            "Commit or stash them first, so `git checkout` and `git clean` can undo the migration.",
          );
        }
      }
    }

    const configs = yield* resolveFunctionConfigs({
      slugs,
      cwd: projectRoot,
      projectRoot,
      supabaseDir,
      configFunctions,
      configDeclaredFunctions: declaredFunctions,
      rawConfigFunctions: rawFunctions,
      importMapOverride: Option.none(),
      noVerifyJwtOverride: Option.none(),
      quiet: true,
      configPath,
    });

    const others = known.filter((slug) => !slugs.includes(slug));
    const otherConfigs =
      others.length === 0
        ? []
        : yield* resolveFunctionConfigs({
            slugs: others,
            cwd: projectRoot,
            projectRoot,
            supabaseDir,
            configFunctions,
            configDeclaredFunctions: declaredFunctions,
            rawConfigFunctions: rawFunctions,
            importMapOverride: Option.none(),
            noVerifyJwtOverride: Option.none(),
            quiet: true,
            configPath,
          });
    const insideFunctions = (target: string) => {
      const relative = toSlash(path.relative(functionsDir, target));
      return relative !== "" && !relative.startsWith("../") && !path.isAbsolute(relative);
    };
    // A function stays if its folder does, or if its configured entrypoint sits elsewhere under
    // supabase/functions: either way `functions deploy` still reads from there.
    const remainingFunctions: Array<RemainingFunction> = [];
    for (const config of otherConfigs) {
      if (
        (yield* fs.exists(path.join(functionsDir, config.slug))) ||
        insideFunctions(config.entrypoint)
      ) {
        remainingFunctions.push({
          slug: config.slug,
          entrypoint: config.entrypoint,
          importMap: config.importMap,
        });
      }
    }
    const remaining = remainingFunctions.length;
    const removesFunctionsDir = remaining === 0;
    const movedSlugDir = (relativeToProject: string) =>
      slugs.find((slug) => relativeToProject.startsWith(`${show(path.join(functionsDir, slug))}/`));
    /** Whether a project-relative path stops existing once the migration is applied. */
    const removedByMigration = (relativeToProject: string) =>
      removesFunctionsDir
        ? relativeToProject.startsWith(`${show(functionsDir)}/`)
        : movedSlugDir(relativeToProject) !== undefined;

    const shared = new Map<string, SharedCopy>();
    const migrations: Array<FunctionMigration> = [];
    for (const config of configs) {
      const slug = config.slug;
      const from = path.join(functionsDir, slug);
      const fromRelative = show(from);
      const warnings: Array<string> = [];

      const entryRelative = toSlash(path.relative(from, config.entrypoint));
      if (entryRelative.startsWith("../") || path.isAbsolute(entryRelative)) {
        return yield* refuse(
          `"${slug}"'s entrypoint ${show(config.entrypoint)} is outside supabase/functions/${slug}.`,
          `Move the entry into supabase/functions/${slug} first, or migrate it by hand.`,
          "config",
        );
      }

      const ownImportMap =
        config.importMap === "" ||
        config.importMap === path.join(from, "deno.json") ||
        config.importMap === path.join(from, "deno.jsonc");
      if (!ownImportMap) {
        warnings.push(
          `its import map ${show(config.importMap)} is not used on compute. Put the imports it needs in supabase/compute/${slug}/deno.json.`,
        );
      }

      const collected = yield* collectLegacySourceTree({
        name: slug,
        projectRoot,
        entrypoint: config.entrypoint,
        importMap: config.importMap,
        onWarning: (text) => output.raw(text, "stderr"),
      });
      const functionsRelative = show(functionsDir);
      const reachedOutside: Array<string> = [];
      let legacy = false;
      for (const file of collected) {
        if (file.path.startsWith(`${fromRelative}/`)) {
          continue;
        }
        if (!ownImportMap && file.path === show(config.importMap)) {
          continue;
        }
        legacy = true;
        if (!file.path.startsWith(`${functionsRelative}/`)) {
          reachedOutside.push(file.path);
          continue;
        }
        const relative = file.path.slice(functionsRelative.length + 1);
        const owner = relative.split("/")[0] ?? "";
        if (slugs.includes(owner)) {
          // Moves with its own function; nothing to copy.
          continue;
        }
        if (known.includes(owner)) {
          return yield* refuse(
            `"${slug}" imports supabase/functions/${relative}, which belongs to the function "${owner}".`,
            `Migrate "${slug}" and "${owner}" together, or move the shared file out of supabase/functions/${owner} first.`,
            "arguments",
          );
        }
        shared.set(relative, { relative, contents: file.contents });
      }

      // A module outside supabase/functions is uploaded from where it is, so its own imports
      // still have to resolve once the migration has moved things.
      for (const outside of reachedOutside) {
        const reached = yield* collectLegacySourceTree({
          name: slug,
          projectRoot,
          entrypoint: path.join(projectRoot, ...outside.split("/")),
          importMap: config.importMap,
          onWarning: () => Effect.void,
        });
        // The function's own import map moves with it and is read from its new place.
        const broken = reached.find(
          (file) => file.path !== show(config.importMap) && removedByMigration(file.path),
        );
        if (broken !== undefined) {
          return yield* refuse(
            `${outside}, which "${slug}" imports, imports ${broken.path}, which this migration moves.`,
            `Point ${outside} at a path outside supabase/functions, then retry.`,
          );
        }
      }

      for (const pattern of config.staticFiles) {
        if (!toSlash(path.relative(from, pattern)).startsWith("../")) {
          continue;
        }
        warnings.push(
          `static_files ${show(pattern)} is outside its folder and is not uploaded on compute. Move the files into supabase/compute/${slug}.`,
        );
      }

      const raw = rawFunctions[slug];
      if (raw !== undefined && Object.keys(configFunctions[slug]?.env ?? {}).length > 0) {
        warnings.push(
          `${entryRef("functions", `${slug}.env`)} is dropped: only \`functions serve\` reads it. Compute reads project secrets.`,
        );
      }

      const verifyJwt = configFunctions[slug]?.verify_jwt ?? true;
      if (verifyJwt) {
        warnings.push(
          'verify_jwt = true is recorded, but compute does not verify JWTs yet, so `compute push` refuses to deploy it publicly. Set exposure = "private", or verify_jwt = false to accept requests without a JWT.',
        );
      }

      const exclude = COMPUTE_RUNTIME_EXCLUSIONS.functions;
      migrations.push({
        slug,
        from,
        to: path.join(computeDir, slug),
        entry: {
          runtime: "functions",
          secrets_scope: "all",
          ...(entryRelative === "index.ts" ? {} : { main: entryRelative }),
          ...(exclude.length === 0 ? {} : { exclude }),
          ...(legacy ? { legacy_source_tree_bundling: true } : {}),
          verify_jwt: verifyJwt,
        },
        declared: raw !== undefined,
        reachedOutside,
        warnings,
      });
    }

    // A file written under supabase/compute must land inside the project, even when a directory
    // such as supabase/compute/_shared is a symlink.
    const computeTarget = Effect.fnUntraced(function* (relative: string) {
      const target = path.join(computeDir, ...relative.split("/"));
      if (!(yield* resolvesInsideProject(projectRoot, target))) {
        return yield* refuse(
          `${show(target)} resolves outside the project.`,
          `Replace the symlink at ${show(target)}, or above it, with a real directory, then retry.`,
        );
      }
      return target;
    });

    const sameAsInCompute = Effect.fnUntraced(function* (relative: string, contents: Uint8Array) {
      const target = yield* computeTarget(relative);
      if (!(yield* fs.exists(target))) {
        return false;
      }
      if (isDeepStrictEqual(new Uint8Array(yield* fs.readFile(target)), new Uint8Array(contents))) {
        return true;
      }
      return yield* refuse(
        `${show(target)} already exists with different contents from supabase/functions/${relative}.`,
        `Make the two copies match, or remove ${show(target)}, then retry.`,
      );
    });

    for (const other of remainingFunctions) {
      // A function that cannot be walked has nothing to lose to this migration that its own
      // deploy would not already report.
      const reached = yield* collectLegacySourceTree({
        name: other.slug,
        projectRoot,
        entrypoint: other.entrypoint,
        importMap: other.importMap,
        onWarning: () => Effect.void,
      }).pipe(Effect.orElseSucceed(() => []));
      for (const file of reached) {
        const moved = movedSlugDir(file.path);
        if (moved !== undefined) {
          return yield* refuse(
            `"${other.slug}" imports ${file.path}, which moving "${moved}" would take away.`,
            `Migrate "${other.slug}" and "${moved}" together, or move the shared file out of supabase/functions/${moved} first.`,
            "arguments",
          );
        }
      }
    }

    const copies: Array<SharedCopy> = [];
    const rest: Array<RestFile> = [];
    if (remaining > 0) {
      for (const file of shared.values()) {
        if (!(yield* sameAsInCompute(file.relative, file.contents))) {
          copies.push(file);
        }
      }
    } else {
      const listed = yield* fs.readDirectory(functionsDir, { recursive: true });
      const links: Array<string> = [];
      // A backslash is an ordinary filename character on POSIX, so only Windows paths convert.
      const entries = listed.map((name) => (path.sep === "\\" ? toSlash(name) : name)).sort();
      for (const entry of entries) {
        if (entry.split("/").includes("..")) {
          return yield* refuse(
            `supabase/functions/${entry} leads outside supabase/functions.`,
            "Rename or remove it, then retry.",
          );
        }
        if (slugs.includes(entry.split("/")[0] ?? "")) {
          continue;
        }
        if (links.some((link) => entry.startsWith(`${link}/`))) {
          continue;
        }
        const absolute = path.join(functionsDir, ...entry.split("/"));
        // A symlink moves as itself, whatever it points at, so it is never followed.
        if (Option.isSome(yield* fs.readLink(absolute).pipe(Effect.option))) {
          links.push(entry);
          const target = yield* computeTarget(entry);
          if (yield* fs.exists(target)) {
            return yield* refuse(
              `${show(target)} already exists, and supabase/functions/${entry} is a symlink.`,
              `Remove one of them, then retry.`,
            );
          }
          rest.push({ relative: entry, duplicate: false });
          continue;
        }
        const info = yield* fs.stat(absolute);
        if (info.type !== "File") {
          continue;
        }
        const contents = yield* fs.readFile(absolute);
        rest.push({ relative: entry, duplicate: yield* sameAsInCompute(entry, contents) });
      }
    }

    const before = (yield* fs.exists(configPath)) ? yield* fs.readFileString(configPath) : "";
    const edit = applyConfigEdits(
      before.trim() === "" && format === "json" ? "{}\n" : before,
      format,
      [
        ...migrations.flatMap((migration) =>
          migration.declared
            ? [{ path: ["functions", migration.slug], remove: true as const }]
            : [],
        ),
        ...migrations.map((migration) => ({
          path: ["compute", migration.slug],
          value: migration.entry,
        })),
      ],
    );
    const after = yield* verifyConfigEdit({
      before,
      edit,
      format,
      migrations,
      configDisplay: show(configPath),
      entryRef,
    });

    yield* Effect.annotateCurrentSpan({
      "compute.migrate_functions.count": migrations.length,
      "compute.migrate_functions.shared_copies": copies.length,
      "compute.migrate_functions.rest_moved": rest.length,
      "compute.migrate_functions.skipped": skipped.length,
      "compute.migrate_functions.legacy_count": migrations.filter(
        (migration) => migration.entry["legacy_source_tree_bundling"] === true,
      ).length,
      "compute.migrate_functions.dry_run": flags.dryRun,
    });

    if (!flags.dryRun) {
      yield* applyMigration({
        computeDir,
        functionsDir,
        configPath,
        after,
        migrations,
        copies,
        rest,
        removesFunctionsDir,
        show,
        writeThrough: configValues.writeThrough,
      });
    }

    const payload = {
      dry_run: flags.dryRun,
      config_path: show(configPath),
      functions: migrations.map((migration) => ({
        slug: migration.slug,
        from: show(migration.from),
        to: show(migration.to),
        compute: migration.entry,
        reached_outside: migration.reachedOutside,
        warnings: migration.warnings,
      })),
      shared_copies: copies.map((copy) => `supabase/compute/${copy.relative}`),
      moved_rest: rest.map((file) => `supabase/compute/${file.relative}`),
      removed_functions_dir: removesFunctionsDir,
      skipped,
      incompatible,
    };
    if (output.format !== "text") {
      yield* output.success("", payload);
      return;
    }

    const lines: Array<string> = [];
    if (flags.dryRun) {
      lines.push("Dry run: nothing was changed.", "");
    }
    for (const migration of migrations) {
      const verb = flags.dryRun ? "Would move" : "Moved";
      lines.push(`${verb} ${show(migration.from)} to ${bold(show(migration.to), process.stdout)}.`);
    }
    if (copies.length > 0) {
      lines.push(
        "",
        `${flags.dryRun ? "Would copy" : "Copied"} shared files into supabase/compute:`,
        ...copies.map((copy) => `  ${copy.relative}`),
        "The originals stay in supabase/functions for the functions still there. An edit to one copy does not reach the other.",
      );
    }
    if (removesFunctionsDir) {
      lines.push("");
      if (rest.length > 0) {
        lines.push(
          `${flags.dryRun ? "Would move" : "Moved"} the rest of supabase/functions into supabase/compute, since no function is left there:`,
          ...rest.map(
            (file) =>
              `  ${file.relative}${file.duplicate ? " (already in supabase/compute, original removed)" : ""}`,
          ),
        );
      }
      lines.push(`${flags.dryRun ? "Would remove" : "Removed"} supabase/functions.`);
    }
    if (skipped.length > 0) {
      lines.push(
        "",
        `Left under [functions], disabled with enabled = false: ${skipped.join(", ")}`,
      );
    }
    if (incompatible.length > 0) {
      lines.push(
        "",
        "Left under [functions], with names compute does not accept:",
        ...incompatible.map((entry) => `  ${entry.slug}: ${entry.reason}`),
      );
    }
    lines.push("", `${flags.dryRun ? "Would record" : "Recorded"} in ${show(configPath)}:`, "");
    for (const migration of migrations) {
      lines.push(
        format === "toml"
          ? appendTomlSection("", `compute.${tomlKey(migration.slug)}`, migration.entry)
          : `compute.${migration.slug}: ${JSON.stringify(migration.entry, null, 2)}\n`,
      );
    }
    const reached = migrations.filter((migration) => migration.reachedOutside.length > 0);
    if (reached.length > 0) {
      lines.push("Imports outside supabase/functions, uploaded from where they are:");
      for (const migration of reached) {
        lines.push(...migration.reachedOutside.map((file) => `  ${migration.slug}: ${file}`));
      }
      lines.push("");
    }
    const warned = migrations.filter((migration) => migration.warnings.length > 0);
    if (warned.length > 0) {
      lines.push("Check before you push:");
      for (const migration of warned) {
        lines.push(...migration.warnings.map((warning) => `  ${migration.slug}: ${warning}`));
      }
      lines.push("");
    }
    yield* output.raw(`${lines.join("\n")}\n`);

    const first = migrations[0]?.slug ?? "";
    // Every path the undo names was clean before the move, so it reverts this migration alone.
    const fromCwd = toSlash(path.relative(runtimeInfo.cwd, projectRoot));
    const git = fromCwd === "" ? "git" : `git -C ${JSON.stringify(fromCwd)}`;
    const undo = inGit
      ? ` Undo with ${aqua(`${git} checkout -- ${show(functionsDir)} ${show(configPath)} && ${git} clean -fdq -- ${show(computeDir)}`)}.`
      : "";
    yield* emitSuccessTrailer(
      flags.dryRun
        ? `Run it without --dry-run to apply.\n`
        : `Deploy with ${aqua(`supabase compute push ${first}`)}.${undo}\n`,
    );
  });

  // Held from the first read to the config write, so two runs can't interleave their edits.
  yield* withProjectLease(projectRoot, migrate).pipe(Effect.ensuring(telemetryState.flush));
});

/**
 * Applies a planned migration. The reversible steps run first and are undone, newest first, if a
 * later one fails; the config is replaced through a rename so it is either old or new. Removing
 * originals already copied, and the emptied `supabase/functions`, cannot be undone and runs last.
 */
const applyMigration = Effect.fnUntraced(function* (plan: {
  readonly computeDir: string;
  readonly functionsDir: string;
  readonly configPath: string;
  readonly after: string;
  readonly migrations: ReadonlyArray<FunctionMigration>;
  readonly copies: ReadonlyArray<SharedCopy>;
  readonly rest: ReadonlyArray<RestFile>;
  readonly removesFunctionsDir: boolean;
  readonly show: (target: string) => string;
  readonly writeThrough: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { computeDir, functionsDir, configPath, show } = plan;
  const undo: Array<Effect.Effect<void>> = [];
  const quietly = <E>(effect: Effect.Effect<void, E>) => effect.pipe(Effect.ignore);
  const inCompute = (relative: string) => path.join(computeDir, ...relative.split("/"));
  const inFunctions = (relative: string) => path.join(functionsDir, ...relative.split("/"));
  let step = "";

  const reversible = Effect.gen(function* () {
    if (!(yield* fs.exists(computeDir))) {
      step = `creating ${show(computeDir)}`;
      yield* fs.makeDirectory(computeDir, { recursive: true });
      undo.push(quietly(fs.remove(computeDir, { recursive: true })));
    }
    for (const migration of plan.migrations) {
      step = `moving ${show(migration.from)}`;
      yield* fs.rename(migration.from, migration.to);
      undo.push(quietly(fs.rename(migration.to, migration.from)));
    }
    for (const copy of plan.copies) {
      const target = inCompute(copy.relative);
      step = `copying ${show(target)}`;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, copy.contents);
      undo.push(quietly(fs.remove(target)));
    }
    for (const file of plan.rest.filter((entry) => !entry.duplicate)) {
      const from = inFunctions(file.relative);
      const target = inCompute(file.relative);
      step = `moving ${show(from)}`;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.rename(from, target);
      undo.push(quietly(fs.rename(target, from)));
    }
    step = `writing ${show(configPath)}`;
    const staged = `${configPath}.migrate-functions`;
    // Exclusive create: anything already at the staged path, such as a symlink a checkout put
    // there, makes the write fail instead of being written through.
    yield* fs.writeFileString(staged, plan.after, { flag: "wx" });
    yield* plan
      .writeThrough(fs.rename(staged, configPath))
      .pipe(Effect.tapError(() => quietly(fs.remove(staged))));
  });

  yield* reversible.pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        for (const revert of undo.toReversed()) {
          yield* revert;
        }
        return yield* refuse(
          `Migrating failed while ${step}: ${cause instanceof Error ? cause.message : String(cause)}`,
          "The completed steps were undone. Fix the cause, then retry.",
        );
      }),
    ),
  );

  const cleanup = Effect.gen(function* () {
    for (const file of plan.rest.filter((entry) => entry.duplicate)) {
      step = `removing ${show(inFunctions(file.relative))}`;
      yield* fs.remove(inFunctions(file.relative));
    }
    if (plan.removesFunctionsDir) {
      step = `removing ${show(functionsDir)}`;
      yield* fs.remove(functionsDir, { recursive: true });
    }
  });
  yield* cleanup.pipe(
    Effect.catch((cause) =>
      refuse(
        `The migration was applied, but ${step} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        `Remove what is left of ${show(functionsDir)} by hand; everything in it is already in ${show(computeDir)}.`,
      ),
    ),
  );
});

/**
 * The edited config has to parse, lose the migrated `functions.<slug>` entries, gain the new
 * `compute.<slug>` ones, and keep everything else as it was. The edits are textual, so reading
 * the result back is the only honest check.
 */
const verifyConfigEdit = Effect.fnUntraced(function* (options: {
  readonly before: string;
  readonly edit: ConfigEditOutcome;
  readonly format: "toml" | "json";
  readonly migrations: ReadonlyArray<FunctionMigration>;
  readonly configDisplay: string;
  readonly entryRef: (table: "functions" | "compute", slug: string) => string;
}) {
  const { before, format, migrations, configDisplay, entryRef } = options;
  const unsafe = (why: string) =>
    refuse(
      `Editing ${configDisplay} ${why}.`,
      `Nothing was changed. Move ${entryRef("functions", "<slug>")} to ${entryRef("compute", "<slug>")} in ${configDisplay} yourself, or rewrite it as a plain ${entryRef("functions", "<slug>")} entry and retry.`,
      "config",
    );
  if (options.edit.kind === "refused") {
    return yield* unsafe(`was refused: ${options.edit.refusal.detail}`);
  }
  const after = options.edit.text;
  const parse = (text: string) =>
    Effect.try({
      try: () =>
        (text.trim() === "" ? {} : parseCliConfigDocument(text, format)) as Record<string, unknown>,
      catch: () => unsafe("would make it unparseable"),
    });
  const original = structuredClone(yield* parse(before));
  const edited = yield* parse(after);

  const functions = (original["functions"] ?? {}) as Record<string, unknown>;
  const compute = { ...((original["compute"] ?? {}) as Record<string, unknown>) };
  for (const migration of migrations) {
    delete functions[migration.slug];
    compute[migration.slug] = migration.entry;
  }
  if (Object.keys(functions).length === 0) {
    delete original["functions"];
  }
  original["compute"] = compute;
  const editedFunctions = edited["functions"] as Record<string, unknown> | undefined;
  if (editedFunctions !== undefined && Object.keys(editedFunctions).length === 0) {
    delete edited["functions"];
  }

  if (
    !isDeepStrictEqual(JSON.parse(JSON.stringify(edited)), JSON.parse(JSON.stringify(original)))
  ) {
    return yield* unsafe("would change more than the migrated functions");
  }
  return after;
});
