import { Layer } from "effect";

import { commandSettingsLayer } from "../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../command-internal/debug-logger.layer.ts";
import { identityStitchLayer } from "../command-internal/identity-stitch.ts";
import { commandCredentialsLayer } from "./command-credentials.layer.ts";
import { commandPlatformApiFactoryLayer } from "./command-platform-api-factory.layer.ts";

const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));
const credentials = commandCredentialsLayer.pipe(
  Layer.provide(cliSettings),
  Layer.provide(debugLoggerLayer),
);

/** Management API factory that resolves its token on first use, so building it never fails without one. */
export const lazyPlatformApiFactoryLayer = commandPlatformApiFactoryLayer.pipe(
  Layer.provide(credentials),
  Layer.provide(cliSettings),
  Layer.provide(debugLoggerLayer),
  Layer.provide(identityStitchLayer),
);
