# Hosted starter templates

A hosted starter deploys a public HTTP app to experimental Supabase Compute. It
works from an empty directory without a local checkout or container runtime. The
selected project must have Compute access. An explicit Compute disable blocks it.

```sh
supabase bootstrap <template>
supabase bootstrap <template> --remote=<project-ref> --yes
supabase bootstrap <template> --new-project
```

The first command offers a project picker. A linked project is used when available.
`--remote=feature-x` selects a branch of the linked project. `--new-project` requires
an interactive run. For automation, create the project
first with `supabase projects create` using explicit `--org-id`, `--region`,
`--db-password` and `--yes` options. Review the template and target, then run
`supabase bootstrap <template> --remote=<project-ref> --yes` using its reference.

Hosted catalog URLs must use a full 40-character Git commit SHA in the GitHub
`tree/<sha>/<path>` URL. Branch names and tags are rejected. Before asking for
secret values or consent, bootstrap prints the repository, commit and template path.
The download uses that pinned URL. Automation can additionally require a reviewed
commit with `--template-sha=<40-character-sha>`. A catalog mismatch stops before
download or project requests. This flag applies only to hosted templates and is
optional, including with `--yes`.

Review the template and target before consenting: a new install can apply
migrations, create Storage buckets and deploy public code. The CLI waits for the
build and its HTTP readiness check. It prints the app URL when the app is ready, without opening a browser or asking
whether to open it.

Deployment checks public exposure before packaging. The shared Compute deploy flow
polls only submissions that are still building. A terminal response is authoritative.
While building, output omits the prior image, and TOML output omits missing fields
because TOML has no null value. Hosted output's `readiness_scope = "service"` means
the named service passed its HTTP check. No build identifier ties that request to
the submitted build.

Bootstrap keeps no install receipts, locks, pending files or saved launches. It
does not change your checkout's link. Old bootstrap files are ignored and left
untouched. Each run reads the current catalog and the selected project's Compute
list, so you can use the same template in another project or check its status from another
directory.

If the manifest's Compute name already exists, bootstrap reports its current
state without installing again. It does not download source, request secrets,
apply SQL, change buckets, probe HTTP readiness, or open a browser. It prints a URL
for an active public app with a positive instance count that is not being deleted.
Building, failed, private, stopped and deleting apps are also reported without
changes. To inspect them from any directory, enable Compute for the recovery command.
Replace the placeholders with your Compute name and project reference.
Use these commands in a POSIX shell.

```sh
SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=true supabase compute status <name> --remote=<ref>
SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=true supabase compute list --remote=<ref>
```

Use these commands in PowerShell. The environment setting remains enabled for
the rest of the PowerShell session.

```powershell
$env:SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED='true'; supabase compute status <name> --remote=<ref>
$env:SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED='true'; supabase compute list --remote=<ref>
```

Structured output includes
`existing`, `build_state`, `exposure`, `declared_instances` and `deleting`, with `url` only when
available. Existing apps use the Compute base URL; only a new deployment uses
the template launch path. It does not claim that an existing app passed a readiness check.
Matching a name does not prove which template created an app.

You can combine templates in one project when their Compute names differ. Choose
unique names for each app and coordinate migration versions and bucket names.
Existing buckets are reused only when their public/private setting matches; a
mismatch stops the install without changing the bucket. Migrations use the normal
`supabase_migrations.schema_migrations` history: matching migrations are skipped,
conflicting versions stop the install. Roles and seed files are not executed.
Pre-seed the project with compatible buckets, migrations and secrets before running
bootstrap when needed.

An error can leave resources already created. There is no rollback or automatic
recovery record. After a lost project-create response, inspect `supabase projects
list` and confirm the request has settled before creating another project. For a
bucket or deploy failure, inspect Storage, migration history and the Compute list
using the enabled command for your shell above before retrying. Do not retry an uncertain create just
because a list is temporarily empty. Preserve existing resources and finish from
reviewed template source if needed. Bootstrap checks the Compute name again after
upload, but another caller can still claim it before deployment. Prevent concurrent
installs to the same name; fully closing that race needs backend support.

For template authors, add an entry like this to the `samples` array in
[supabase-community/supabase-samples/samples.json](https://github.com/supabase-community/supabase-samples/blob/main/samples.json):

```json
{
  "name": "my-app",
  "description": "A hosted HTTP starter.",
  "url": "https://github.com/example/starters/tree/0123456789abcdef0123456789abcdef01234567/my-app",
  "start": "",
  "hosted": {
    "compute": "my-app",
    "readinessPath": "/health",
    "launchPath": "/"
  }
}
```

Publish the source repository referenced by `url` with this layout:

```text
my-app/
  supabase/
    config.toml
    compute/
      my-app/
        index.mjs
```

Use portable literal values in `supabase/config.toml`:

```toml
[compute.my-app]
runtime = "node"
size = "2gb"
exposure = "public"
secrets_scope = "none"
```

The service at `supabase/compute/my-app/index.mjs` can be:

```js
export default {
  fetch(request) {
    return new Response(new URL(request.url).pathname === "/health" ? "ready" : "Hello");
  },
};
```

Hosted templates must use `secrets_scope = "none"` or an explicit list of names.
Broad `"all"` and `"supabase"` scopes are rejected.

For an app that uses Slack credentials, limit its secrets scope to the exact names
it reads, for example:

```toml
[compute.my-app]
runtime = "node"
size = "2gb"
exposure = "public"
secrets_scope = ["MY_APP_SLACK_BOT_TOKEN", "MY_APP_SLACK_SIGNING_SECRET"]
```

Explicit custom names in the scope are required inputs. The CLI lists all required
custom names, including pre-seeded ones, before asking for values or consent and
before making changes. It never prints their values. Interactive runs ask for
missing values with hidden entry, then save them after consent. Values are stored
as project-wide secrets. This Compute receives the listed names; other project
services may also access these secrets. Existing values are preserved;
platform-provided `SUPABASE_` names do not prompt. Noninteractive, agent and machine
output runs (`-o json`, `-o yaml`, `-o toml`) stop with the missing names and
instructions to pre-seed them using
`supabase secrets set --env-file <private-env-file> --remote=<project-ref> --yes`.
Review the target and secret names before running that command, then review the
template and retry `supabase bootstrap <template> --remote=<project-ref> --yes`.
Interactive entry preserves the exact value, including surrounding whitespace,
and rejects empty values.
Never put credential values in the template. Bootstrap rechecks names before saving,
but the secrets API can still overwrite a concurrent external write; preventing
that race needs backend support. Avoid concurrent secret changes during install. Shell overrides, downloaded `.env` files and `env()`
references are not used in downloaded config. The template's Compute entry must
match `hosted.compute`; its source is validated before resource changes.

Add `"migrations": true` to `hosted` to apply files under `supabase/migrations/`.
Add `"storage": [{ "name": "my-app-uploads", "public": false }]` to request a
private bucket. Both are optional. Readiness and launch paths default to `/` and
must stay on the app's origin. The app owns authentication and authorization.
The hosted path does not execute `start`; ordinary templates keep their existing
local bootstrap behavior.
