import { isDeepStrictEqual } from "node:util";
import { inferFunctionsManifest } from "@supabase/config/effect/io";
import { cliConfigFormatForPath, parseCliConfigDocument } from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path } from "effect";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { aqua, bold } from "../../../../command-internal/colors.ts";
import { collectText } from "../../../../command-internal/container-cli.ts";
import { pathHasUncommittedChanges } from "../../../../command-internal/git-status.ts";
import { CliConfigValues } from "../../../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { emitSuccessTrailer } from "../../../../shared/cli/success-trailer.ts";
import { readComputeSection } from "../../../../shared/compute/compute-config.ts";
import { computeRootDir } from "../../../../shared/compute/compute-paths.ts";
import {
  COMPUTE_RUNTIME_EXCLUSIONS,
  validateComputeNameMessage,
} from "../../../../shared/compute/compute-runtimes.ts";
import {
  appendTomlSection,
  removeTomlTable,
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
import { withChildTraceEnv, withProcessSpan } from "../../../../shared/telemetry/spans.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import type { ComputeMigrateFunctionsFlags } from "./migrate-functions.command.ts";
import { ComputeMigrateFunctionsError } from "./migrate-functions.errors.ts";

/**
 * `supabase compute migrate-functions [slug...]` — move Edge Functions from
 * `supabase/functions/` and `[functions.<slug>]` to `supabase/compute/` and
 * `[compute.<slug>]` on the functions runtime; every enabled one when none is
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

/** A file left in `supabase/functions/` once no function remains there. */
interface RestFile {
  readonly relative: string;
  /** Already in `supabase/compute/` with the same contents, so the original is only removed. */
  readonly duplicate: boolean;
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

const refuse = (detail: string, suggestion: string) =>
  new ComputeMigrateFunctionsError({ detail, suggestion });

/** Stages the moves, so git shows them as renames. */
const gitAdd = Effect.fnUntraced(function* (cwd: string, paths: ReadonlyArray<string>) {
  const args = ["add", "-A", "--", ...paths];
  const result = yield* withProcessSpan(
    "Git.add",
    { executable: "git", argCount: args.length },
    (traceEnv) =>
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner;
          const handle = yield* spawner.spawn(
            ChildProcess.make(
              "git",
              args,
              withChildTraceEnv(
                { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
                traceEnv,
              ),
            ),
          );
          const [exitCode, stderr] = yield* Effect.all(
            [handle.exitCode.pipe(Effect.map(Number)), collectText(handle.stderr)],
            { concurrency: "unbounded" },
          );
          return { exitCode, stderr };
        }),
      ),
    (outcome) => outcome.exitCode,
  );
  if (result.exitCode !== 0) {
    return yield* refuse(
      `git add ${paths.join(" ")} failed: ${result.stderr.trim()}`,
      "The files are moved but not staged. Stage them yourself with `git add -A supabase`.",
    );
  }
});

export const computeMigrateFunctions = Effect.fn("compute.migrateFunctions")(function* (
  flags: ComputeMigrateFunctionsFlags,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const telemetryState = yield* TelemetryState;
  const settings = yield* CommandSettings;
  const configValues = yield* CliConfigValues;

  yield* Effect.gen(function* () {
    const projectRoot = settings.workdir;
    const supabaseDir = path.join(projectRoot, "supabase");
    const functionsDir = path.join(supabaseDir, "functions");
    const computeDir = computeRootDir(path, projectRoot);
    const show = (target: string) => toSlash(path.relative(projectRoot, target));

    const resolved = yield* configValues.load({ workdir: projectRoot, projectRef: Option.none() });
    const configPath = resolved.hasConfigFile
      ? resolved.loaded.path
      : path.join(supabaseDir, "config.toml");
    if (resolved.hasConfigFile && cliConfigFormatForPath(configPath) !== "toml") {
      return yield* refuse(
        `${show(configPath)} is not a TOML file, and migrate-functions only edits supabase/config.toml.`,
        "Move the function by hand: rename its folder to supabase/compute/<slug> and add a [compute.<slug>] entry.",
      );
    }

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
    const slugs = bare
      ? known.filter((slug) => !skipped.includes(slug))
      : [...new Set(flags.functionNames)];
    if (slugs.length === 0) {
      return yield* refuse(
        known.length === 0
          ? "There are no functions in supabase/functions to migrate."
          : `Every function in supabase/functions is disabled: ${known.join(", ")}.`,
        known.length === 0
          ? "Create one with `supabase functions new`."
          : "Enable the ones to run on compute, then retry.",
      );
    }
    for (const slug of slugs) {
      if (computeSection.compute[slug] !== undefined) {
        return yield* refuse(
          `[compute.${slug}] is already configured in ${show(configPath)}.`,
          known.includes(slug)
            ? `Remove [compute.${slug}] first, or leave "${slug}" under Functions.`
            : `"${slug}" is already migrated. Deploy it with \`supabase compute push ${slug}\`.`,
        );
      }
      if (!known.includes(slug)) {
        return yield* refuse(
          `There is no function "${slug}" in supabase/functions or ${show(configPath)}.`,
          known.length === 0
            ? "Create one with `supabase functions new`."
            : `Functions found: ${known.join(", ")}.`,
        );
      }
      if (configFunctions[slug]?.enabled === false) {
        return yield* refuse(
          `"${slug}" is disabled with enabled = false under [functions.${slug}].`,
          "Enable it first if you want to run it on compute.",
        );
      }
      const invalidName = validateComputeNameMessage(slug);
      if (invalidName !== undefined) {
        return yield* refuse(
          `"${slug}" can't be a compute name: ${invalidName}`,
          "Rename the function first, or move it by hand under a valid compute name.",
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

    let git = Option.none<boolean>();
    if (!flags.dryRun) {
      const touched = [functionsDir, configPath];
      if (yield* fs.exists(computeDir)) {
        touched.push(computeDir);
      }
      for (const target of touched) {
        const changed = yield* pathHasUncommittedChanges(target);
        if (Option.getOrElse(changed, () => false)) {
          return yield* refuse(
            `${show(target)} has uncommitted changes.`,
            "Commit or stash them first, so `git checkout` and `git clean` can undo the migration.",
          );
        }
        git = Option.isSome(changed) ? changed : git;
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

    const shared = new Map<string, SharedCopy & { readonly slug: string }>();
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
        shared.set(relative, { relative, contents: file.contents, slug });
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
          `[functions.${slug}.env] is dropped: only \`functions serve\` reads it. Compute reads project secrets.`,
        );
      }

      const verifyJwt = configFunctions[slug]?.verify_jwt ?? true;
      if (verifyJwt) {
        warnings.push(
          "verify_jwt = true is recorded, but compute does not verify JWTs yet: it accepts requests without one.",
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

    const sameAsInCompute = Effect.fnUntraced(function* (relative: string, contents: Uint8Array) {
      const target = path.join(computeDir, ...relative.split("/"));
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

    let remaining = 0;
    for (const slug of known) {
      if (!slugs.includes(slug) && (yield* fs.exists(path.join(functionsDir, slug)))) {
        remaining += 1;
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
      for (const entry of listed.map(toSlash).sort()) {
        if (slugs.includes(entry.split("/")[0] ?? "")) {
          continue;
        }
        const info = yield* fs.stat(path.join(functionsDir, ...entry.split("/")));
        if (info.type !== "File") {
          continue;
        }
        const contents = yield* fs.readFile(path.join(functionsDir, ...entry.split("/")));
        rest.push({ relative: entry, duplicate: yield* sameAsInCompute(entry, contents) });
      }
    }

    const before = (yield* fs.exists(configPath)) ? yield* fs.readFileString(configPath) : "";
    let after = before;
    for (const migration of migrations) {
      if (migration.declared) {
        after = removeTomlTable(after, "functions", migration.slug);
      }
      after = appendTomlSection(after, `compute.${tomlKey(migration.slug)}`, migration.entry);
    }
    yield* verifyConfigEdit(before, after, migrations, show(configPath));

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

    const viaGit = Option.isSome(git);
    const removesFunctionsDir = remaining === 0;
    if (!flags.dryRun) {
      yield* fs.makeDirectory(computeDir, { recursive: true });
      for (const migration of migrations) {
        yield* fs.rename(migration.from, migration.to);
      }
      for (const copy of copies) {
        const target = path.join(computeDir, ...copy.relative.split("/"));
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFile(target, copy.contents);
      }
      for (const file of rest) {
        const from = path.join(functionsDir, ...file.relative.split("/"));
        if (file.duplicate) {
          yield* fs.remove(from);
          continue;
        }
        const target = path.join(computeDir, ...file.relative.split("/"));
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.rename(from, target);
      }
      if (removesFunctionsDir) {
        yield* fs.remove(functionsDir, { recursive: true });
      }
      if (viaGit) {
        yield* gitAdd(projectRoot, [show(functionsDir), show(computeDir)]);
      }
      yield* configValues.writeThrough(fs.writeFileString(configPath, after));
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
    if (viaGit && !flags.dryRun) {
      lines.push("", "Staged the moves with git, so they show as renames.");
    }
    lines.push("", `${flags.dryRun ? "Would record" : "Recorded"} in ${show(configPath)}:`, "");
    for (const migration of migrations) {
      lines.push(appendTomlSection("", `compute.${tomlKey(migration.slug)}`, migration.entry));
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
    yield* emitSuccessTrailer(
      flags.dryRun
        ? `Run it without --dry-run to apply.\n`
        : `Deploy with ${aqua(`supabase compute push ${first}`)}. Undo with ${aqua("git reset -q -- supabase && git checkout -- supabase && git clean -fdq supabase/compute")}.\n`,
    );
  }).pipe(Effect.ensuring(telemetryState.flush));
});

/**
 * The edited config has to parse, lose the migrated `[functions.<slug>]` tables, gain the new
 * `[compute.<slug>]` ones, and keep everything else as it was. The edits are textual, so reading
 * the result back is the only honest check.
 */
const verifyConfigEdit = Effect.fnUntraced(function* (
  before: string,
  after: string,
  migrations: ReadonlyArray<FunctionMigration>,
  configDisplay: string,
) {
  const unsafe = (why: string) =>
    refuse(
      `Editing ${configDisplay} ${why}.`,
      `Nothing was changed. Move [functions.<slug>] to [compute.<slug>] in ${configDisplay} yourself, or rewrite it as a plain [functions.<slug>] table and retry.`,
    );
  const parse = (text: string) =>
    Effect.try({
      try: () => parseCliConfigDocument(text, "toml") as Record<string, unknown>,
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
});
