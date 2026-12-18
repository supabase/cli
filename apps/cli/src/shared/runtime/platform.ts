/*
 * The CLI's platform implementation. Every layer and helper bound to a JavaScript runtime comes
 * from this module, for the CLI, its scripts and its tests, so moving to another runtime edits
 * this file only. Lint keeps `@effect/platform-node` imports out of the rest of `apps/cli`.
 * Subpath imports keep the package's other modules (HTTP client, Redis, workers) unloaded.
 */
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeTerminal from "@effect/platform-node/NodeTerminal";

/** The services `layer` provides: child processes, file system, path, stdio and terminal. */
export type Services = NodeServices.NodeServices;

/** Child processes, file system, path, stdio and terminal. Carries no crypto. */
export const layer = NodeServices.layer;

/** Every `effect/crypto` family, each with its own `SecureRandom`. */
export const cryptoLayer = NodeCrypto.layer;
export const secureRandomLayer = NodeCrypto.layerSecureRandom;
export const digestLayer = NodeCrypto.layerDigest;

/** Paths for the host OS. */
export const pathLayer = NodePath.layer;
/** POSIX paths on every OS, for URLs, object keys and container paths. */
export const posixPathLayer = NodePath.layerPosix;
/** Windows paths on every OS. */
export const win32PathLayer = NodePath.layerWin32;

export const fileSystemLayer = NodeFileSystem.layer;
export const childProcessSpawnerLayer = NodeChildProcessSpawner.layer;

export const runMain = NodeRuntime.runMain;
export const makeTerminal = NodeTerminal.make;
export const streamFromReadable = NodeStream.fromReadable;
export const makeHttpServer = NodeHttpServer.make;
export const makeSocketServer = NodeSocketServer.make;
