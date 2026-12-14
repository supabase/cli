/**
 * ImgProxy mounts Storage's volumes via `VolumesFrom`, so it runs only with Storage; the caller
 * must pass the same enabled value into `StorageEnvInput.imageTransformationEnabled`.
 */

import { serviceContainerName } from "../../../command-internal/docker-ids.ts";
import type { StartContainerSpec } from "../../../command-internal/db-bootstrap/docker-create-args.ts";

/** No `config.toml` field feeds these values. */
export function buildImgproxyEnv(): Record<string, string> {
  return {
    IMGPROXY_BIND: ":5001",
    IMGPROXY_LOCAL_FILESYSTEM_ROOT: "/",
    IMGPROXY_USE_ETAG: "false",
    IMGPROXY_USE_LAST_MODIFIED: "false",
    IMGPROXY_MAX_SRC_RESOLUTION: "50",
    IMGPROXY_MAX_SRC_FILE_SIZE: "25000000",
    IMGPROXY_MAX_ANIMATION_FRAMES: "60",
    IMGPROXY_AUTO_WEBP: "true",
    IMGPROXY_PRESETS: "default=width:3000/height:8192",
    IMGPROXY_FORMAT_QUALITY: "jpeg=80,avif=62,webp=80",
  };
}

export interface ImgproxyContainerSpecInput {
  /** The sanitized project id — see `serviceContainerName`'s callers. */
  readonly projectId: string;
  /** Docker network to attach to — the `--network-id` override or the project's default network. */
  readonly networkId: string;
  /** Already resolved/pulled by the caller (`image-prepull.ts`). */
  readonly image: string;
}

/** No ports: Storage reaches ImgProxy only through its network alias (`IMGPROXY_URL`). */
export function buildImgproxyContainerSpec(input: ImgproxyContainerSpecInput): StartContainerSpec {
  return {
    image: input.image,
    containerName: serviceContainerName("imgproxy", input.projectId),
    env: buildImgproxyEnv(),
    binds: [],
    volumesFrom: [serviceContainerName("storage", input.projectId)],
    healthcheck: {
      test: ["CMD", "imgproxy", "health"],
      intervalSeconds: 10,
      timeoutSeconds: 2,
      retries: 3,
    },
    restartPolicy: "unless-stopped",
    networkId: input.networkId,
    networkAliases: ["imgproxy"],
    labels: {},
  };
}
