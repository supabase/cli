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
`--remote=feature-x` selects a branch of the linked project. Project creation needs
an organization, region and database password; automation must provide the required
values or the command stops before creating anything.

Review the template and target before consenting: a new install can apply
migrations, create Storage buckets and deploy public code. The CLI waits for the
build and its HTTP readiness check. Interactive text runs then open the app in your
browser; other runs print its URL.

Bootstrap keeps no install receipts, locks, pending files or saved launches. It
does not change your checkout's link. Old bootstrap files are ignored and left
untouched. Each run reads the current catalog and the selected project's Compute
list, so you can use the same template in another project or open it from another
directory.

If the manifest's Compute name already exists, bootstrap reports that app instead
of installing again. It does not download source, request secrets, apply SQL,
or change buckets. An active public app with a
positive instance count can be opened after a separate prompt, which defaults to
no. `--yes` accepts that prompt. Noninteractive and machine output runs report the
existing app after checking HTTP readiness, without opening a browser. Declining
the interactive open prompt skips that HTTP request. Building, failed, private, stopped or
deleting apps require inspection with `supabase compute status`; bootstrap does
not replace or repair them. Matching a name does not prove which template created
an app.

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
bucket or deploy failure, inspect Storage, migration history and `supabase compute
list --remote=<project-ref>` before retrying. Do not retry an uncertain create just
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
  "url": "https://github.com/example/starters/tree/main/my-app",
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

For an app that uses Slack credentials, limit its secrets scope to the exact names
it reads, for example:

```toml
[compute.my-app]
runtime = "node"
size = "2gb"
exposure = "public"
secrets_scope = ["MY_APP_SLACK_BOT_TOKEN", "MY_APP_SLACK_SIGNING_SECRET"]
```

Explicit custom names in the scope are required inputs. Interactive runs ask for
missing values with hidden entry, then save them after consent. Values are stored
as project-wide secrets. This Compute receives the listed names; other project
services may also access these secrets. Existing values are preserved;
platform-provided `SUPABASE_` names do not prompt. Noninteractive, agent and machine
output runs (`-o json`, `-o yaml`, `-o toml`) stop with the missing names and
instructions to pre-seed them using
`supabase secrets set --env-file <private-env-file> --remote=<project-ref> --yes`.
Interactive entry trims surrounding whitespace and rejects empty values. Pre-seed
values that must preserve surrounding whitespace instead.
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
