import { Context, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { CommandSettings } from "../../config/command-settings.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { sanitizeErrorBody } from "../../command-internal/http-errors.ts";
import { BootstrapTemplateDownloadError, BootstrapTemplateListError } from "./bootstrap.errors.ts";

export const HostedTemplateManifest = Schema.Struct({
  compute: Schema.NonEmptyString,
  storage: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: Schema.NonEmptyString, public: Schema.optionalKey(Schema.Boolean) }),
    ),
  ),
  migrations: Schema.optionalKey(Schema.Boolean),
  readinessPath: Schema.optionalKey(Schema.String),
  launchPath: Schema.optionalKey(Schema.String),
});

export interface HostedTemplateManifest extends Schema.Schema.Type<typeof HostedTemplateManifest> {}

export interface StarterTemplate {
  readonly name: string;
  readonly description: string;
  readonly url: string;
  readonly start: string;
  readonly hosted?: unknown;
}

interface TemplateServiceShape {
  /** Fetches and decodes `samples.json` from the `supabase-community/supabase-samples` repo. */
  readonly listSamples: Effect.Effect<ReadonlyArray<StarterTemplate>, BootstrapTemplateListError>;
  /**
   * Downloads every file under a `https://github.com/<owner>/<repo>/tree/<ref>/<root>` template
   * URL into `targetDir`, preserving the directory layout below `<root>`, with concurrency 5.
   */
  readonly download: (
    templateUrl: string,
    targetDir: string,
  ) => Effect.Effect<void, BootstrapTemplateDownloadError>;
}

export class TemplateService extends Context.Service<TemplateService, TemplateServiceShape>()(
  "supabase/cli/TemplateService",
) {}

const GITHUB_API = "https://api.github.com";
const SAMPLES_OWNER = "supabase-community";
const SAMPLES_REPO = "supabase-samples";
const DOWNLOAD_CONCURRENCY = 5;

interface GithubContentEntry {
  readonly type?: string;
  readonly name?: string;
  readonly path?: string;
  readonly content?: string;
  readonly encoding?: string;
  readonly download_url?: string | null;
}

function isStarterTemplate(value: unknown): value is StarterTemplate {
  return (
    typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
  );
}

const jsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

// Preserve an explicit non-200 / parse failure (already a tagged error); wrap any
// transport / filesystem cause in the same tagged error so the channel stays narrow.
const wrapDownloadCause = (cause: unknown) =>
  Effect.fail(
    new BootstrapTemplateDownloadError({
      message: `failed to download template: ${cause}`,
    }),
  );

export const templateServiceLayer = Layer.effect(
  TemplateService,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const output = yield* Output;

    // Raises the anonymous GitHub API rate limit when set; requests are anonymous otherwise.
    const cliSettings = yield* CommandSettings;
    const githubToken = cliSettings.githubToken;

    const contentsRequest = (owner: string, repo: string, contentPath: string, ref: string) => {
      const encodedPath = contentPath
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      let request = HttpClientRequest.get(
        `${GITHUB_API}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${ref}`,
      ).pipe(HttpClientRequest.setHeader("Accept", "application/vnd.github.v3+json"));
      if (Option.isSome(githubToken)) {
        request = request.pipe(
          HttpClientRequest.setHeader(
            "Authorization",
            `Bearer ${Redacted.value(githubToken.value)}`,
          ),
        );
      }
      return request;
    };

    const listSamples = Effect.gen(function* () {
      const response = yield* httpClient
        .execute(contentsRequest(SAMPLES_OWNER, SAMPLES_REPO, "samples.json", "main"))
        .pipe(
          Effect.mapError(
            (cause) =>
              new BootstrapTemplateListError({
                message: `failed to list samples: ${cause}`,
              }),
          ),
        );
      if (response.status !== 200) {
        const body = sanitizeErrorBody(yield* response.text.pipe(Effect.orElseSucceed(() => "")));
        return yield* new BootstrapTemplateListError({
          message: `failed to list samples: status ${response.status}: ${body}`,
        });
      }
      const payload = yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new BootstrapTemplateListError({ message: `failed to decode samples: ${cause}` }),
        ),
      );
      const decoded = Buffer.from(
        ((payload as GithubContentEntry).content ?? "").replaceAll("\n", ""),
        "base64",
      ).toString("utf8");
      const parsed = yield* jsonValue(decoded).pipe(
        Effect.mapError(
          (cause) =>
            new BootstrapTemplateListError({
              message: `failed to parse samples: ${cause.message}`,
            }),
        ),
      );
      const samples = (parsed as { samples?: ReadonlyArray<unknown> }).samples ?? [];
      const templates = samples.filter(isStarterTemplate);
      yield* Effect.annotateCurrentSpan("template.count", templates.length);
      return templates;
    }).pipe(Effect.withSpan("TemplateService.listSamples"));

    const downloadFile = Effect.fnUntraced(
      function* (localPath: string, remoteUrl: string) {
        const response = yield* httpClient.execute(HttpClientRequest.get(remoteUrl));
        if (response.status !== 200) {
          return yield* new BootstrapTemplateDownloadError({
            message: `failed to download template: status ${response.status}`,
          });
        }
        const bytes = new Uint8Array(yield* response.arrayBuffer);
        yield* fs.makeDirectory(path.dirname(localPath), { recursive: true });
        yield* fs.writeFile(localPath, bytes);
      },
      Effect.catchTags({ HttpClientError: wrapDownloadCause, PlatformError: wrapDownloadCause }),
    );

    const download = Effect.fn("TemplateService.download")(
      function* (templateUrl: string, targetDir: string) {
        // e.g. https://github.com/supabase/supabase/tree/master/examples/user-management
        const parsed = new URL(templateUrl);
        const parts = parsed.pathname.split("/");
        const owner = parts[1] ?? "";
        const repo = parts[2] ?? "";
        const ref = parts[4] ?? "";
        const root = parts.slice(5).join("/").replace(/\/+$/, "");

        const downloads: Array<{ readonly localPath: string; readonly remoteUrl: string }> = [];
        const queue: Array<string> = [root];
        while (queue.length > 0) {
          const contentPath = queue.shift() ?? "";
          const response = yield* httpClient.execute(
            contentsRequest(owner, repo, contentPath, ref),
          );
          if (response.status !== 200) {
            const body = sanitizeErrorBody(
              yield* response.text.pipe(Effect.orElseSucceed(() => "")),
            );
            return yield* new BootstrapTemplateDownloadError({
              message: `failed to download template: status ${response.status}: ${body}`,
            });
          }
          const payload = yield* response.json;
          if (!Array.isArray(payload)) {
            return yield* new BootstrapTemplateDownloadError({
              message: `failed to download template: expected a directory listing for ${contentPath}`,
            });
          }
          const listing = payload as ReadonlyArray<GithubContentEntry>;
          for (const entry of listing) {
            const entryPath = entry.path ?? "";
            if (entry.type === "file") {
              // Strip `<root>` on a path-segment boundary so a sibling directory that merely
              // shares the prefix (e.g. `examples/app-2` under `root="examples/app"`) is never
              // mis-sliced.
              const relative =
                root === ""
                  ? entryPath
                  : entryPath === root
                    ? ""
                    : entryPath.startsWith(`${root}/`)
                      ? entryPath.slice(root.length + 1)
                      : entryPath;
              const localPath = path.join(targetDir, ...relative.split("/").filter(Boolean));
              // Defence-in-depth: reject a malicious `path` (e.g. `../../etc/x`)
              // that would escape the target directory.
              const resolvedTarget = path.resolve(targetDir);
              const resolvedLocal = path.resolve(localPath);
              if (
                resolvedLocal !== resolvedTarget &&
                !resolvedLocal.startsWith(resolvedTarget + path.sep)
              ) {
                return yield* new BootstrapTemplateDownloadError({
                  message: `failed to download template: entry escapes target directory: ${entryPath}`,
                });
              }
              // GitHub returns a null `download_url` for files over 1 MB and submodules; without
              // this guard, the `?? ""` fallback would issue `GET ""` with a confusing error.
              if (entry.download_url == null || entry.download_url.length === 0) {
                return yield* new BootstrapTemplateDownloadError({
                  message: `failed to download template: unsupported entry (no download URL): ${entryPath}`,
                });
              }
              downloads.push({ localPath, remoteUrl: entry.download_url });
            } else if (entry.type === "dir") {
              queue.push(entryPath);
            } else {
              yield* output.raw(`Ignoring ${entry.type}: ${entryPath}\n`, "stderr");
            }
          }
        }

        yield* Effect.annotateCurrentSpan("file.count", downloads.length);
        yield* Effect.forEach(downloads, (job) => downloadFile(job.localPath, job.remoteUrl), {
          concurrency: DOWNLOAD_CONCURRENCY,
        });
      },
      Effect.catchTag("HttpClientError", wrapDownloadCause),
    );

    return TemplateService.of({ listSamples, download });
  }),
);
