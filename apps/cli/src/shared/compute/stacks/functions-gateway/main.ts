// Serves every Edge Function in ./functions from one process, routing `/<slug>/*` to the
// function's own handler the way self-hosted Edge Functions do. A compute with a single function
// serves it at `/` instead. `functions.json` lists what is served and each function's `verify_jwt`
// setting.
import { withSupabase } from "@supabase/server";
import { verifyAuth } from "@supabase/server/core";

import manifest from "./functions.json" with { type: "json" };

interface FunctionEntry {
  readonly entrypoint: string;
  readonly verify_jwt: boolean;
}

type Handler = (request: Request) => Response | Promise<Response>;

const functions: Record<string, FunctionEntry> = manifest.functions;
const handlers = new Map<string, Promise<Handler>>();

/** Functions call `Deno.serve` at module scope, so loads are serialized while it is intercepted. */
let loading: Promise<unknown> = Promise.resolve();

function load(slug: string, entry: FunctionEntry): Promise<Handler> {
  const run = async (): Promise<Handler> => {
    const originalServe = Deno.serve;
    let captured: Handler | undefined;

    const intercept = (...args: unknown[]) => {
      const handler =
        args.find((arg) => typeof arg === "function") ??
        args
          .map((arg) => (arg as { handler?: unknown } | undefined)?.handler)
          .find((h) => typeof h === "function");

      captured = handler as Handler | undefined;

      return {
        finished: new Promise<void>(() => {}),
        shutdown: () => Promise.resolve(),
        ref() {},
        unref() {},
        addr: { transport: "tcp", hostname: "0.0.0.0", port: 0 },
      };
    };
    (Deno as { serve: unknown }).serve = intercept;

    try {
      const module = await import(new URL(`./${entry.entrypoint}`, import.meta.url).href);

      const exported = module.default;
      if (!captured && typeof exported === "function") {
        captured = exported;
      }
      if (!captured && typeof exported?.fetch === "function") {
        captured = (request) => exported.fetch(request);
      }
    } finally {
      (Deno as { serve: unknown }).serve = originalServe;
    }

    if (!captured) {
      throw new Error(`function "${slug}" did not register a request handler`);
    }

    return captured;
  };
  const result = loading.then(run, run);
  loading = result.catch(() => undefined);
  return result;
}

function handlerFor(slug: string, entry: FunctionEntry): Promise<Handler> {
  let handler = handlers.get(slug);
  if (!handler) {
    handler = load(slug, entry);
    handlers.set(slug, handler);
    // A failed boot is retried on the next request instead of being cached.
    handler.catch(() => handlers.delete(slug));
  }

  return handler;
}

export default {
  fetch: withSupabase({ auth: "none" }, async (req, _ctx) => {
    const url = new URL(req.url);
    if (url.pathname === "/_internal/health") {
      return Response.json({ status: "ok" });
    }

    if (url.pathname === "/_internal/functions") {
      return Response.json({
        functions: Object.entries(functions).map(([slug, { verify_jwt }]) => ({
          slug,
          verify_jwt,
        })),
      });
    }

    const slugs = Object.keys(functions);
    const slug = slugs.length === 1 ? (slugs[0] ?? "") : (url.pathname.split("/")[1] ?? "");
    const entry = Object.hasOwn(functions, slug) ? functions[slug] : undefined;
    if (!entry) {
      return Response.json({ message: "Function not found" }, { status: 404 });
    }

    if (entry.verify_jwt && req.method !== "OPTIONS") {
      const { error } = await verifyAuth(req, { auth: "user" });
      if (error) {
        return Response.json({ message: error.message }, { status: error.status });
      }
    }

    let handler: Handler;
    try {
      handler = await handlerFor(slug, entry);
      console.info(`Serving request for: '${slug}'`);
    } catch (error) {
      console.error(`[functions] ${slug}:`, error);
      return Response.json(
        {
          code: "BOOT_ERROR",
          message: "Function failed to boot (please check logs)",
        },
        { status: 503 },
      );
    }

    try {
      return await handler(req);
    } catch (error) {
      console.error(`[functions] ${slug}:`, error);
      return Response.json(
        {
          code: "WORKER_ERROR",
          message: "Function exited due to an error (please check logs)",
        },
        { status: 500 },
      );
    }
  }),
};
