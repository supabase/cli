import * as net from "node:net";
import process from "node:process";
import { Effect } from "effect";
import { Agent, type Dispatcher } from "undici";

import type { DbConnectError } from "./db-connection.errors.ts";

/**
 * `RequestInit` plus the per-request connection options each runtime honours: Bun reads `tls`,
 * Node's fetch reads an undici `dispatcher`.
 */
export interface TlsFetchRequestInit extends RequestInit {
  tls?: { ca?: string; serverName?: string };
  dispatcher?: Dispatcher;
}

/** Bun's fetch honours `tls` but ignores `dispatcher`; Node's fetch does the opposite. */
export const runsOnBun = process.versions.bun !== undefined;

const caAgents = new Map<string, Agent>();

/**
 * Fetch options that make the request trust only `ca`: both Bun's `tls.ca` and Node's `ca` option
 * replace the default roots, so the connection accepts nothing else.
 */
export function trustCaInit(ca: string): TlsFetchRequestInit {
  if (runsOnBun) return { tls: { ca } };
  let agent = caAgents.get(ca);
  if (agent === undefined) {
    agent = new Agent({ connect: { ca } });
    caAgents.set(ca, agent);
  }
  return { dispatcher: agent };
}

/** Resolves a hostname to its addresses; `dohFetch` passes its DNS-over-HTTPS resolver. */
export type HostResolver = (host: string) => Effect.Effect<readonly string[], DbConnectError>;

/** Returns Node-side fetch options that dial a pinned address for one host. */
export type AddressPinner = (host: string, address: string) => TlsFetchRequestInit;

/**
 * Creates a pinner whose shared undici agent dials the pinned address for the host it was pinned
 * for (the URL, `Host` header, SNI, and certificate checks keep using that host, since Node's
 * fetch drops a caller-set `Host` header) and resolves any other hostname, such as a redirect
 * target, through `resolve` rather than system DNS.
 */
export function createAddressPinner(resolve: HostResolver): AddressPinner {
  const pins = new Map<string, string>();
  const agent = new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        const pinned = pins.get(hostname);
        const addresses =
          pinned === undefined ? Effect.runPromise(resolve(hostname)) : Promise.resolve([pinned]);
        addresses.then(
          (resolved) => {
            const entries = resolved.map((address) => ({ address, family: net.isIP(address) }));
            const [first] = entries;
            if (first === undefined) callback(new Error(`no address resolved for ${hostname}`), []);
            else if (options.all === true) callback(null, entries);
            else callback(null, first.address, first.family);
          },
          (error: unknown) =>
            callback(error instanceof Error ? error : new Error(String(error)), []),
        );
      },
    },
  });
  return (host, address) => {
    pins.set(host, address);
    return { dispatcher: agent };
  };
}
