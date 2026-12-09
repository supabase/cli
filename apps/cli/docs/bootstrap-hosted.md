# Hosted starter templates

A hosted starter deploys an application to experimental Supabase Compute. It does not
need a local application checkout or a local container runtime. Hosted deployment is
opt in through the hosted template you choose. An explicit Compute disable in your
shell or project configuration blocks hosted bootstrap.

```sh
supabase bootstrap <template>
```

Choose an existing project or create one when prompted. For automation, select a
project explicitly:

```sh
supabase bootstrap <template> --remote=<project-ref> --yes
```

To deploy to a branch of the linked project, pass its name with the same selector:

```sh
supabase bootstrap <template> --remote=feature-x --yes
```

The CLI resolves the branch to its own project ref and saves that target in the
launch receipt. Reopening the template uses the same branch project and preserves
the checkout's existing link.

Use a project you own and review the template before confirming. The template can
apply database migrations, create Storage buckets and deploy a public application.
The CLI waits for the deployment and its HTTP readiness check before reporting the
application URL. Interactive text runs open the ready application in your browser.
Noninteractive runs print the result without opening a browser.

To create a project for the starter, use `--new-project` instead of `--remote`.
Project creation still requires an organization, a region and a database password;
provide the values requested by the CLI. A newly created project must also have
access to experimental Compute; project creation alone does not grant that access. Keep the same working directory when
retrying or reopening a deployment: the CLI stores its project and application
receipt under `supabase/.temp/` there. Keep this directory private.

Running the same command after a successful deployment reopens the existing
application using its saved launch settings, even if the catalog entry changes.
Reopening a named saved launch also works if its original sample was removed or the
catalog is unavailable. A partial
launch can resume only while its manifest and downloaded source remain unchanged.
Hosted source is temporary; the receipt directory does not contain source for `compute push`.
Before creating a project or Storage bucket, bootstrap saves a pending intent. A
lost response or interruption leaves that intent in place and blocks another create,
even if a list request does not yet show the resource. The APIs do not provide a
request identity that bootstrap can use to prove whether an uncertain create succeeded.

For an uncertain project create, run `supabase projects list` with the original
account and profile. Have support confirm the original request has settled. If a
project was created, keep it and use a separate workdir with
`supabase bootstrap <template> --remote=<confirmed-project-ref>`; do not pass
`--new-project` again. Only if the original request is confirmed to have created no
project, remove the `.pending-project` intent file named in the error and retry.

For an uncertain bucket create, run
`supabase storage ls ss:/// --experimental --remote=<project-ref>` and check bucket
visibility in the dashboard. Have support confirm the original request has settled.
Only if no bucket was created, remove the `.pending-bucket` intent file named in the
error and retry. A missing bucket in a list alone does not establish that the request
failed. If the bucket was created, preserve it and download the original template
source. Review and finish its Storage and migration setup manually, then inspect
`supabase compute list --remote=<project-ref>`.
Confirm the template's Compute name is unused before running
`supabase compute push <compute-name> --remote=<project-ref>` from that source
directory. If the name is taken, choose an unused name and update the reviewed
source and configuration first. Bootstrap does not adopt the bucket by name or require
deleting other resources to finish the application.

Explicit create rejections clear their pending intent so the failure can be corrected
and retried. Timeouts, server failures and unreadable success responses keep it.
An interrupted Compute deploy request also leaves a pending intent; bootstrap will
not resubmit it even if no Compute is listed yet. Interrupted or failed accepted
Compute builds cannot be identified safely by the current API and require reconciliation. A bucket whose
creation succeeded without a saved ownership receipt also requires reconciliation.
Bootstrap refuses to adopt existing resources without proof of ownership.
To launch corrected source, use a separate working directory and a different project.
A fresh directory cannot adopt the original project's Compute deployment or buckets.

Hosted templates add a `hosted` object to their catalog entry:

```json
{
  "name": "my-app",
  "description": "A hosted application starter.",
  "url": "https://github.com/example/starters/tree/main/my-app",
  "start": "",
  "hosted": {
    "compute": "web",
    "migrations": true,
    "storage": [{ "name": "uploads", "public": false }],
    "readinessPath": "/health",
    "launchPath": "/app"
  }
}
```

The downloaded template must contain a Supabase configuration with a matching
Compute entry and its source directory. The Compute entry must explicitly select
a secrets scope; prefer `secrets_scope = "none"` when the app needs no project
secrets. Downloaded configuration uses literal values; `env()` references are refused,
and shell overrides and downloaded `.env` files are not applied to it. The CLI
validates and packages the Compute source before changing hosted resources.
Use a public HTTP application with an optional readiness path and launch path on
that application's origin. Both paths are optional and default to `/`.
`readinessPath` must return a successful HTTP response before bootstrap reports the
application as ready. `launchPath` selects the page opened after deployment. The deployed application owns user
authentication and authorization. The hosted path does not execute the
catalog's `start` command. Ordinary templates without `hosted` retain the existing
bootstrap workflow and local startup instructions.
