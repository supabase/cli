import {
  dockerfileServiceImage,
  dockerfileServiceImageRaw,
} from "../../shared/services/dockerfile-images.ts";
import { slimImageForCurrentPin } from "../../shared/services/slim-images.ts";
import {
  tagForServiceVersion,
  type LocalServiceVersionName,
  type LocalServiceVersionOverrides,
} from "../../shared/services/services.shared.ts";

/**
 * Resolves the image for `alias`, replacing its tag with `serviceVersions`' pin for
 * `localServiceName` when one is present.
 *
 * Only the current Dockerfile pin is slim-translated; a historical `.temp` pin stays on
 * docker.io since those slim tags aren't published.
 */
export function resolvePinnedImage(
  alias: string,
  localServiceName: LocalServiceVersionName,
  serviceVersions: LocalServiceVersionOverrides,
  slim: boolean,
): string {
  const raw = serviceVersions[localServiceName]?.trim() ?? "";
  return slimImageForCurrentPin(
    alias,
    dockerfileServiceImageRaw(alias),
    raw.length === 0 ? undefined : tagForServiceVersion(localServiceName, raw),
    slim,
  );
}

/** A `.temp`-pinned service image and the bundled image that replaces it when it is unpublished. */
export interface PinnedImageFallback {
  readonly service: LocalServiceVersionName;
  readonly pin: string;
  readonly image: string;
  readonly bundled: string;
}

/** `undefined` when `localServiceName` has no pin or its pin resolves to the bundled image. */
export function pinnedImageFallback(
  alias: string,
  localServiceName: LocalServiceVersionName,
  serviceVersions: LocalServiceVersionOverrides,
  slim: boolean,
): PinnedImageFallback | undefined {
  const raw = serviceVersions[localServiceName]?.trim() ?? "";
  if (raw.length === 0) {
    return undefined;
  }
  const pin = tagForServiceVersion(localServiceName, raw);
  const image = resolvePinnedImage(alias, localServiceName, serviceVersions, slim);
  const bundled = dockerfileServiceImage(alias, slim);
  return image === bundled ? undefined : { service: localServiceName, pin, image, bundled };
}
