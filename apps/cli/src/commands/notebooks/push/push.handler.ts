import { Effect, Option } from "effect";
import { sanitizeInlineName } from "../../../command-internal/http-errors.ts";
import { requireHostedMutationConsent } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { NotebookNotFoundError } from "../notebooks.errors.ts";
import { notebookResult, rejectNotebooksEnvOutput } from "../notebooks.output.ts";
import {
  deleteRemoteNotebook,
  downloadNotebook,
  ensureNotebookDestinationsUnique,
  ensureRemoteNotebookNamesUnique,
  listLocalNotebooks,
  listRemoteNotebooks,
  notebooksDir,
  promptNotebooksReconcile,
  readNotebookFile,
  uploadNotebook,
  writeNotebookFile,
  type NotebooksReconcileChoice,
} from "../notebooks.shared.ts";
import type { NotebooksPushFlags } from "./push.command.ts";

/**
 * `supabase notebooks push [name]` — write `supabase/notebooks/` into the
 * project.
 *
 * The mirror of `pull`: the checkout is the source, and every file is written to
 * the notebook of that name, or to a new one when the project has none. What is
 * left over — a project notebook naming no local file — is the divergence this
 * command asks about, for the same reason `pull` asks about its own.
 *
 * Every file is read and decoded before the first write, so a directory holding
 * one unreadable notebook fails without having half-pushed the rest.
 */
export const notebooksPush = Effect.fn("notebooks.push")(function* (flags: NotebooksPushFlags) {
  const api = yield* CommandPlatformApi;
  const cliSettings = yield* CommandSettings;

  const workdir = cliSettings.workdir;
  const dir = yield* notebooksDir(workdir);

  // Refused before the project is resolved: failing at emit time would mean
  // failing after the project has already changed.
  yield* rejectNotebooksEnvOutput();

  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  const local = yield* listLocalNotebooks(workdir);
  const requested = Option.getOrUndefined(flags.notebookName);

  if (requested !== undefined && !local.includes(requested)) {
    return yield* new NotebookNotFoundError({
      detail: `${dir} has no notebook named "${requested}".`,
      suggestion: "Run supabase notebooks pull <notebook-id> to write the project's copy first.",
    });
  }

  const selected = requested === undefined ? local : [requested];

  // Read before anything is sent: one unreadable file stops the whole push
  // rather than leaving the project half-written.
  const files = yield* Effect.forEach(selected, (name) =>
    readNotebookFile(workdir, name).pipe(Effect.map((file) => ({ name, file }))),
  );

  const remote = yield* listRemoteNotebooks(api, ref);
  yield* ensureRemoteNotebookNamesUnique(
    requested === undefined ? remote : remote.filter((notebook) => notebook.name === requested),
  );

  // Only a whole-directory push reconciles: with a name given, the project's
  // other notebooks are not this invocation's business.
  const remoteOnly =
    requested === undefined ? remote.filter((notebook) => !local.includes(notebook.name)) : [];

  let choice: NotebooksReconcileChoice = "keep";
  if (remoteOnly.length > 0) {
    choice = yield* promptNotebooksReconcile({
      summary: `${remoteOnly.length} project notebook(s) are not in ${dir}:`,
      names: remoteOnly.map((notebook) => notebook.name),
      copyLabel: `Write them into ${dir}`,
      deleteLabel: "Delete them from the project",
    });
  }
  // Resolve and validate the selected plan before the first upload.
  if (choice === "copy") {
    yield* ensureNotebookDestinationsUnique(
      workdir,
      remoteOnly.map((notebook) => notebook.name),
    );
  }
  const downloads =
    choice === "copy"
      ? yield* Effect.forEach(remoteOnly, (notebook) =>
          downloadNotebook(api, ref, notebook).pipe(Effect.map((file) => ({ notebook, file }))),
        )
      : [];

  const remoteByName = new Map(remote.map((notebook) => [notebook.name, notebook]));
  if (files.length > 0 || choice === "delete") {
    yield* requireHostedMutationConsent({
      action: `Push ${files.length} notebook(s)${choice === "delete" ? ` and delete ${remoteOnly.length} from the project` : ""}`,
      details: [
        ...files.map(
          ({ name }) =>
            `${remoteByName.has(name) ? "Update" : "Create"} ${sanitizeInlineName(name)}`,
        ),
        ...(choice === "delete"
          ? remoteOnly.map((notebook) => `Delete ${sanitizeInlineName(notebook.name)}`)
          : []),
      ],
    });
  }

  const created: Array<string> = [];
  const updated: Array<string> = [];
  for (const { name, file } of files) {
    const result = yield* uploadNotebook({
      api,
      ref,
      name,
      file,
      existing: remoteByName.get(name),
    });
    (result === "created" ? created : updated).push(name);
  }

  let deleted: Array<string> = [];
  const pulled: Array<string> = [];
  if (choice === "delete") {
    for (const notebook of remoteOnly) {
      yield* deleteRemoteNotebook(api, ref, notebook);
    }
    deleted = remoteOnly.map((notebook) => notebook.name);
  }
  for (const { notebook, file } of downloads) {
    yield* writeNotebookFile(workdir, notebook.name, file);
    pulled.push(notebook.name);
  }

  yield* Effect.annotateCurrentSpan({
    "notebook.created_count": created.length,
    "notebook.updated_count": updated.length,
    "notebook.deleted_count": deleted.length,
    "notebook.pulled_count": pulled.length,
  });

  const payload = {
    project_ref: ref,
    notebooks_dir: dir,
    created,
    updated,
    deleted,
    pulled,
  };

  return yield* notebookResult(payload);
});
