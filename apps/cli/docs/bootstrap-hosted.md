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
application. A failed deployment can be retried from the same directory. The CLI preserves
completed provisioning steps and binds a partial retry to the downloaded source. The CLI
refuses an application with the same name when it has no matching receipt, and
refuses a receipt that belongs to a different project.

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
secrets. Use a public HTTP application, a readiness path and an optional launch
path on that application's origin. `launchPath` selects the page opened after the
readiness check; it defaults to `/`. The deployed application owns user
authentication and authorization. The hosted path does not execute the
catalog's `start` command. Ordinary templates without `hosted` retain the existing
bootstrap workflow and local startup instructions.
