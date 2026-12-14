import { LegacyProjectState } from "../../shared/config/legacy-project-state.service.ts";
import { Effect, FileSystem, Option, Path } from "effect";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { CommandCredentials } from "../../auth/command-credentials.service.ts";
import {
  INVALID_PROJECT_REF_MESSAGE,
  PROJECT_REF_PATTERN,
} from "../../config/project-ref.service.ts";
import { CommandProject } from "../../command-internal/command-project.service.ts";
import { failOnInvalidConfigValue } from "../../command-internal/config-value-passthrough.ts";
import { readDbConfig } from "../../command-internal/db-config.read.ts";
import { resolveDbImage } from "../../command-internal/db-image.ts";
import { resolveEdgeRuntimeImage } from "../../command-internal/edge-runtime-image.ts";
import { readServiceVersionOverrides } from "../../command-internal/service-version-overrides.ts";
import { currentProjectStateMode } from "../../shared/config/project-state-mode.ts";
import { readLinkSnapshot } from "../../shared/config/link-snapshot.ts";
import { currentStackBackend } from "../../command-internal/stack-backend.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { Output } from "../../shared/output/output.service.ts";
import {
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTomlListWrapper,
} from "../../command-internal/struct-output.encoders.ts";
import {
  fetchLinkedServiceVersions,
  formatServicesWarning,
  listLocalServiceVersions,
  type LocalServiceImageOverrides,
  mergeRemoteServiceVersions,
  renderServicesWarning,
  type ServiceVersionRow,
} from "../../shared/services/services.shared.ts";
import { slimImagesEnabled } from "../../shared/services/slim-images.ts";
import type { ServicesFlags } from "./services.command.ts";
import { ServicesEnvNotSupportedError } from "./services.errors.ts";
import { stackServiceVersions } from "./services-local-stack.ts";

/**
 * Struct shape for `imageVersion`: field order is name, local, remote (not
 * alphabetical), and `remote` is always emitted even when empty.
 */
const IMAGE_VERSION_SHAPE = shapeStruct([
  ["name", shapeString],
  ["local", shapeString],
  ["remote", shapeString],
]);

export const SERVICES_LIST_SHAPE = shapeSlice(IMAGE_VERSION_SHAPE);

export const SERVICES_TOML_WRAPPER_SHAPE = shapeTomlListWrapper("services", IMAGE_VERSION_SHAPE);

export const services = Effect.fn("services")(function* (_flags: ServicesFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const cliSettings = yield* CommandSettings;
  const credentials = yield* CommandCredentials;
  const project = yield* CommandProject;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyState = yield* LegacyProjectState;

  const linkedProjectRef = yield* Effect.gen(function* () {
    if (Option.isSome(cliSettings.projectId)) {
      return cliSettings.projectId;
    }

    if ((yield* currentProjectStateMode) === "stack") {
      return yield* readLinkSnapshot(fs, path, cliSettings.workdir).pipe(
        Effect.map((snapshot) => snapshot.ref),
        Effect.catch((cause) =>
          output
            .raw(`failed to load project ref: ${cause.message}\n`, "stderr")
            .pipe(Effect.as(Option.none<string>())),
        ),
      );
    }

    const exists = yield* legacyState
      .exists(cliSettings.workdir, "projectRef")
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return Option.none<string>();
    }

    // Warns on a ref-file read error, but treats a NotFound race between the
    // exists() check and this read as simply unlinked (silent, no warning).
    // Only the "failed to load project ref: " prefix is compatibility-bearing.
    const content = yield* legacyState.read(cliSettings.workdir, "projectRef").pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
      Effect.catch((cause) =>
        output.raw(`failed to load project ref: ${String(cause)}\n`, "stderr").pipe(Effect.as("")),
      ),
    );
    const trimmed = content.trim();
    return trimmed.length === 0 ? Option.none<string>() : Option.some(trimmed);
  });

  if (Option.isSome(linkedProjectRef)) yield* project.register(linkedProjectRef.value);

  const accessToken = yield* credentials.getAccessToken.pipe(
    Effect.catchTag("InvalidAccessTokenError", () => Effect.succeedNone),
  );

  const validLinkedRef = Option.filter(linkedProjectRef, (ref) => PROJECT_REF_PATTERN.test(ref));
  const backend = yield* currentStackBackend;
  yield* Effect.annotateCurrentSpan({
    "stack.backend": backend.kind,
    "project.linked": Option.isSome(validLinkedRef),
  });
  if (Option.isSome(linkedProjectRef) && Option.isNone(validLinkedRef)) {
    // A malformed linked ref still warns, but the remote call is skipped:
    // `fetchLinkedServiceVersions` embeds the ref unescaped into the tenant
    // gateway hostname, so proceeding could redirect the service-role key to
    // an attacker-controlled host. Emitted before the config-load warning to
    // preserve output order.
    yield* output.raw(`${INVALID_PROJECT_REF_MESSAGE}\n`, "stderr");
  }

  let rows: ReadonlyArray<ServiceVersionRow>;
  if (backend.kind === "stack") {
    const remote =
      Option.isSome(validLinkedRef) && Option.isSome(accessToken)
        ? yield* fetchLinkedServiceVersions({
            apiUrl: cliSettings.apiUrl,
            projectHost: cliSettings.projectHost,
            projectRef: validLinkedRef.value,
            accessToken: accessToken.value,
            userAgent: cliSettings.userAgent,
            maxRetries: Option.getOrUndefined(cliSettings.apiMaxRetries),
          })
        : {};
    const result = yield* stackServiceVersions(cliSettings.workdir, remote);
    if (result.configError !== undefined) {
      yield* output.raw(`${result.configError}; using default stack catalog versions\n`, "stderr");
    }
    rows = result.rows;
  } else {
    yield* failOnInvalidConfigValue(cliSettings.workdir, linkedProjectRef);
    const tomlValues = yield* readDbConfig(
      fs,
      path,
      cliSettings.workdir,
      Option.getOrUndefined(linkedProjectRef),
    ).pipe(
      Effect.withSpan("services.readConfig"),
      Effect.catchTag("DbConfigLoadError", (error) =>
        output.raw(`${error.message}\n`, "stderr").pipe(Effect.as(null)),
      ),
    );
    const serviceVersions =
      tomlValues === null ? {} : yield* readServiceVersionOverrides(fs, path, cliSettings.workdir);
    const postgresImage =
      tomlValues === null
        ? undefined
        : (yield* resolveDbImage(
            fs,
            path,
            cliSettings.workdir,
            tomlValues.majorVersion,
            Option.getOrUndefined(tomlValues.orioledbVersion),
          )).image;
    const edgeRuntimeImage =
      tomlValues === null
        ? undefined
        : yield* resolveEdgeRuntimeImage(fs, path, cliSettings.workdir, tomlValues.denoVersion);
    const imageOverrides: LocalServiceImageOverrides = {};
    if (postgresImage !== undefined) {
      imageOverrides.postgres = postgresImage;
    }
    if (edgeRuntimeImage !== undefined) {
      imageOverrides["edge-runtime"] = edgeRuntimeImage;
    }
    const localImageOptions = {
      slim: yield* slimImagesEnabled,
      imageOverrides,
      normalizeVersionTags: false,
      serviceVersions,
      slimCurrentPinOnly: true,
    };

    rows = listLocalServiceVersions(localImageOptions);
    if (Option.isSome(validLinkedRef) && Option.isSome(accessToken)) {
      const remote = yield* fetchLinkedServiceVersions({
        apiUrl: cliSettings.apiUrl,
        projectHost: cliSettings.projectHost,
        projectRef: validLinkedRef.value,
        accessToken: accessToken.value,
        userAgent: cliSettings.userAgent,
        maxRetries: Option.getOrUndefined(cliSettings.apiMaxRetries),
      });
      rows = mergeRemoteServiceVersions(remote, localImageOptions);
    }
  }

  yield* Effect.annotateCurrentSpan({ "service.count": rows.length });

  const warning = renderServicesWarning(
    rows,
    backend.kind === "stack"
      ? {
          heading: "The stack service versions differ from your linked project:",
          recommendation:
            "Run supabase link to update services set to linked (the default) in supabase/supabase.lock; services pinned in [local.services] keep their version.",
        }
      : {},
  );
  if (warning !== undefined) {
    yield* output.raw(formatServicesWarning(warning, output.format === "text"), "stderr");
  }

  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new ServicesEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }

  return { output: { services: rows, message: "" as const } };
});
