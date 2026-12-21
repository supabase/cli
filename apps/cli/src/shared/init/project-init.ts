import { Effect, FileSystem, Path, Predicate, Schema } from "effect";
import { parseJsonc, updateJsonDocument } from "@supabase/config/internal";
import { promptYesNo } from "../../command-internal/prompt-yes-no.ts";
import { supabaseEnvBool } from "../../command-internal/supabase-env.ts";
import { sanitizeProjectId } from "../config/project-id.ts";
import { Output } from "../output/output.service.ts";
import { Tty } from "../runtime/tty.service.ts";
import {
  INIT_GITIGNORE_TEMPLATE,
  INIT_README_TEMPLATE,
  INTELLIJ_DENO_TEMPLATE,
  VSCODE_EXTENSIONS_TEMPLATE,
  VSCODE_SCHEMA_TRUST_TEMPLATE,
  VSCODE_SETTINGS_TEMPLATE,
  renderCliConfigTemplate,
} from "./project-init.templates.ts";
import { InitParseSettingsError } from "./project-init.errors.ts";

const decodeJsonObject = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

// Parses a settings file through a Schema boundary so malformed JSON surfaces
// as a typed `InitParseSettingsError` (never a fiber defect) and a
// non-object document is rejected.
function parseJsonObject(pathname: string, contents: string) {
  const parseFailure = (reason: string) =>
    new InitParseSettingsError({
      detail: `Could not parse JSON in ${pathname}: ${reason}`,
      suggestion: `Fix or remove ${pathname}, then rerun \`supabase init\`.`,
    });
  return Effect.try({
    try: () => parseJsonc(contents),
    catch: (error) => parseFailure(error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.flatMap((value) =>
      decodeJsonObject(value).pipe(Effect.mapError((error) => parseFailure(error.message))),
    ),
  );
}

export interface ProjectInitOptions {
  readonly cwd: string;
  readonly force: boolean;
  readonly useOrioledb: boolean;
  readonly interactive: boolean;
  /**
   * Auto-confirms the interactive IDE-settings prompts: with `--yes`/
   * `SUPABASE_YES`, `init -i` echoes the accepted VS Code prompt to stderr
   * and writes the settings instead of blocking on a TTY. Callers without a
   * `--yes` flag pass `false`.
   */
  readonly yes: boolean;
  readonly withVscodeSettings: boolean;
  readonly withIntellijSettings: boolean;
  /** Persist `experimental.stack.enabled` and omit default stack listener ports. */
  readonly experimentalStack?: boolean;
  /** Write `[db.migrations.checks]`; see {@link resolveInitMigrationChecks}. */
  readonly migrationChecks?: boolean;
}

/**
 * Shell-only opt-in that writes migration checks into new projects while the feature is
 * dogfooded; it has no config key.
 */
export const resolveInitMigrationChecks = supabaseEnvBool("SUPABASE_EXPERIMENTAL_MIGRATION_CHECKS");

// Files/directories are pinned to 0644/0755 explicitly rather than relying
// on Node's umask-masked defaults, which only coincide under the common 022.
const INIT_FILE_MODE = 0o644;
const INIT_DIR_MODE = 0o755;

function writeJsonFile(pathname: string, contents: Record<string, unknown>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // `contents` was just decoded from JSON, so encoding it back cannot fail.
    const json = yield* encodePrettyJson(contents).pipe(Effect.orDie);
    yield* fs.writeFileString(pathname, `${json}\n`, { mode: INIT_FILE_MODE });
  });
}

function mergeJsonObjects(
  existing: Readonly<Record<string, unknown>>,
  template: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(template)) {
    const current = merged[key];
    merged[key] =
      Predicate.isObject(current) && Predicate.isObject(value)
        ? mergeJsonObjects(current, value)
        : value;
  }
  return merged;
}

/** Merges `template` into the JSON(C) file at `pathname`, keeping existing comments unless a minimal edit is impossible; writes the template when the file is absent or empty. */
function mergeJsonSettingsFile(pathname: string, template: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(pathname))) {
      yield* fs.writeFileString(pathname, template, { mode: INIT_FILE_MODE });
      return;
    }

    const existing = yield* fs.readFileString(pathname);
    if (existing.trim().length === 0) {
      yield* fs.writeFileString(pathname, template, { mode: INIT_FILE_MODE });
      return;
    }

    const merged = mergeJsonObjects(
      yield* parseJsonObject(pathname, existing),
      yield* parseJsonObject(pathname, template),
    );
    const edited = updateJsonDocument(existing, merged);
    if (edited === undefined) {
      yield* writeJsonFile(pathname, merged);
      return;
    }
    yield* fs.writeFileString(pathname, edited, { mode: INIT_FILE_MODE });
  });
}

const SCHEMA_TRUST_KEY = "json.schemaDownload.trustedDomains";
const SCHEMA_TRUST_DOMAIN = "https://supabase.com/schemas/";

/** Adds the hosted schema domain to an existing `.vscode/settings.json` unless it already lists it,
 * failing rather than dropping the file's comments; resolves to whether the file changes (or would,
 * with `dryRun`). */
export const trustSupabaseSchemaDomain = Effect.fnUntraced(function* (
  cwd: string,
  options?: { readonly dryRun?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const settingsPath = path.join(cwd, ".vscode", "settings.json");
  if (!(yield* fs.exists(settingsPath))) {
    return false;
  }
  const before = yield* fs.readFileString(settingsPath);
  let after = VSCODE_SCHEMA_TRUST_TEMPLATE;
  if (before.trim().length > 0) {
    const existing = yield* parseJsonObject(settingsPath, before);
    const trusted = existing[SCHEMA_TRUST_KEY];
    if (Predicate.isObject(trusted) && Object.hasOwn(trusted, SCHEMA_TRUST_DOMAIN)) {
      return false;
    }
    const merged = mergeJsonObjects(
      existing,
      yield* parseJsonObject(settingsPath, VSCODE_SCHEMA_TRUST_TEMPLATE),
    );
    const edited = updateJsonDocument(before, merged);
    if (edited === undefined) {
      return yield* new InitParseSettingsError({
        detail: `${settingsPath} could not be edited without dropping its comments, so it was left unchanged`,
        suggestion: `Add "${SCHEMA_TRUST_DOMAIN}": true under "${SCHEMA_TRUST_KEY}" in ${settingsPath}.`,
      });
    }
    after = edited;
  }
  if (after === before) {
    return false;
  }
  if (options?.dryRun !== true) {
    yield* fs.writeFileString(settingsPath, after, { mode: INIT_FILE_MODE });
  }
  return true;
});

// Text mode only: structured output has no field to disclose a settings edit in.
const trustSchemaDomainAfterInit = Effect.fn("Init.trustSchemaDomain")(function* (cwd: string) {
  const output = yield* Output;
  if (output.format !== "text") {
    yield* Effect.annotateCurrentSpan("init.vscode_trust", "skipped");
    return;
  }
  const result = yield* trustSupabaseSchemaDomain(cwd).pipe(
    Effect.match({
      onSuccess: (updated) => ({ updated, failure: undefined }),
      onFailure: (error) => ({
        updated: false,
        failure: error instanceof InitParseSettingsError ? error.detail : error.message,
      }),
    }),
  );
  yield* Effect.annotateCurrentSpan(
    "init.vscode_trust",
    result.failure !== undefined ? "failed" : result.updated ? "updated" : "unchanged",
  );
  if (result.updated) {
    yield* output.raw(`Updated .vscode/settings.json (trusts ${SCHEMA_TRUST_DOMAIN}).\n`);
  }
  if (result.failure !== undefined) {
    yield* output.raw(
      `Warning: Could not update .vscode/settings.json: ${result.failure}. Add "${SCHEMA_TRUST_DOMAIN}": true under "${SCHEMA_TRUST_KEY}" to trust the config schema.\n`,
      "stderr",
    );
  }
});

export const writeVscodeConfig = Effect.fnUntraced(function* (
  cwd: string,
  options?: { readonly announce?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;

  const vscodeDir = path.join(cwd, ".vscode");
  const extensionsPath = path.join(vscodeDir, "extensions.json");
  const settingsPath = path.join(vscodeDir, "settings.json");

  yield* fs.makeDirectory(vscodeDir, { recursive: true, mode: INIT_DIR_MODE });
  yield* mergeJsonSettingsFile(extensionsPath, VSCODE_EXTENSIONS_TEMPLATE);
  yield* mergeJsonSettingsFile(settingsPath, VSCODE_SETTINGS_TEMPLATE);

  if (options?.announce ?? true) {
    yield* output.raw("Generated VS Code settings in .vscode/settings.json.\n");
    yield* output.raw(
      "Please install the Deno extension for VS Code: https://marketplace.visualstudio.com/items?itemName=denoland.vscode-deno\n",
    );
  }
});

export const writeIntelliJConfig = Effect.fnUntraced(function* (
  cwd: string,
  options?: { readonly announce?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;

  const intellijDir = path.join(cwd, ".idea");
  const denoPath = path.join(intellijDir, "deno.xml");

  yield* fs.makeDirectory(intellijDir, { recursive: true, mode: INIT_DIR_MODE });
  yield* fs.writeFileString(denoPath, INTELLIJ_DENO_TEMPLATE, { mode: INIT_FILE_MODE });

  if (options?.announce ?? true) {
    yield* output.raw("Generated IntelliJ settings in .idea/deno.xml.\n");
    yield* output.raw(
      "Please install the Deno plugin for IntelliJ: https://plugins.jetbrains.com/plugin/14382-deno\n",
    );
  }
});

// `--yes`/`SUPABASE_YES` auto-accepts the VS Code prompt without reaching IntelliJ.
const promptForIdeSettings = Effect.fnUntraced(function* (cwd: string, yes: boolean) {
  const output = yield* Output;

  if (yield* promptYesNo(output, yes, "Generate VS Code settings for Deno?", true)) {
    yield* writeVscodeConfig(cwd);
    return;
  }

  if (yield* promptYesNo(output, yes, "Generate IntelliJ IDEA settings for Deno?", false)) {
    yield* writeIntelliJConfig(cwd);
  }
});

const isInGitRepo = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (let current = cwd; ; current = path.dirname(current)) {
    if (yield* fs.exists(path.join(current, ".git"))) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
  }
});

const ensureSupabaseGitignore = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!(yield* isInGitRepo(cwd))) {
    return;
  }

  const gitignorePath = path.join(cwd, "supabase", ".gitignore");

  if (yield* fs.exists(gitignorePath)) {
    const existing = yield* fs.readFileString(gitignorePath);
    if (existing.includes(INIT_GITIGNORE_TEMPLATE)) {
      return;
    }
    // Always prepends a line break before appending, even to an empty file,
    // producing a leading blank line in that case.
    yield* fs.writeFileString(gitignorePath, `${existing}\n${INIT_GITIGNORE_TEMPLATE}`);
    return;
  }

  // No mode here: the file already exists, and `writeFileString`'s mode only
  // applies at creation.
  yield* fs.writeFileString(gitignorePath, INIT_GITIGNORE_TEMPLATE, { mode: INIT_FILE_MODE });
});

const ensureSupabaseReadme = Effect.fn("Init.ensureReadme")(function* (supabaseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readmePath = path.join(supabaseDir, "README.md");
  const created = yield* fs
    .writeFileString(readmePath, INIT_README_TEMPLATE, { flag: "wx", mode: INIT_FILE_MODE })
    .pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
    );
  yield* Effect.annotateCurrentSpan("init.readme", created ? "created" : "kept");
});

/**
 * Scaffolds the local project files (config.jsonc, .gitignore, README.md, optional IDE
 * settings). This owns the mechanical filesystem work only — it does not
 * decide how an already-initialized project is reported. When a
 * `config.json`, `config.jsonc` or `config.toml` already exists and `force` is
 * not set it short-circuits with `created: false` and the existing file's path,
 * leaving the caller free to treat that as a hard error or a graceful no-op.
 * With `force`, `config.json` and `config.toml` are removed once the fresh
 * `config.jsonc` is written, so it is the one the loader reads.
 */
export const initProject = Effect.fnUntraced(function* (options: ProjectInitOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tty = yield* Tty;
  const output = yield* Output;

  const supabaseDir = path.join(options.cwd, "supabase");
  const configJsoncPath = path.join(supabaseDir, "config.jsonc");
  const configJsonPath = path.join(supabaseDir, "config.json");
  const configTomlPath = path.join(supabaseDir, "config.toml");

  if (!options.force) {
    for (const candidate of [configJsonPath, configJsoncPath, configTomlPath]) {
      if (yield* fs.exists(candidate)) {
        return { created: false, configPath: candidate };
      }
    }
  }

  const projectId = sanitizeProjectId(path.basename(options.cwd)) || "supabase";

  yield* fs.makeDirectory(supabaseDir, { recursive: true, mode: INIT_DIR_MODE });
  // Runs before the config write, which marks the project initialized and makes a retry stop early.
  yield* ensureSupabaseReadme(supabaseDir);
  // Replaces a symlinked config.jsonc instead of writing through to its target.
  yield* fs.remove(configJsoncPath, { force: true });
  yield* fs.writeFileString(
    configJsoncPath,
    renderCliConfigTemplate(projectId, options.useOrioledb, {
      experimentalStack: options.experimentalStack,
      migrationChecks: options.migrationChecks,
    }),
    { mode: INIT_FILE_MODE },
  );
  for (const staleConfigPath of [configJsonPath, configTomlPath]) {
    yield* fs.remove(staleConfigPath, { force: true });
  }
  yield* ensureSupabaseGitignore(options.cwd);

  // Requires text mode (json/stream-json stay payload-only and never scaffold
  // IDE settings as an undisclosed side effect) and an interactive stdout,
  // since clack renders its prompt UI there. `yes` lifts the stdout
  // requirement: no prompt renders when the answer is auto-confirmed, so
  // `init -i --yes` with a piped stdout still writes the VS Code settings.
  const effectiveInteractive =
    options.interactive &&
    tty.stdinIsTty &&
    output.format === "text" &&
    (output.interactive || options.yes);
  if (effectiveInteractive) {
    yield* promptForIdeSettings(options.cwd, options.yes);
  }
  if (options.withVscodeSettings) {
    yield* writeVscodeConfig(options.cwd);
  }
  if (options.withIntellijSettings) {
    yield* writeIntelliJConfig(options.cwd);
  }
  yield* trustSchemaDomainAfterInit(options.cwd);

  return { created: true, configPath: configJsoncPath };
});
