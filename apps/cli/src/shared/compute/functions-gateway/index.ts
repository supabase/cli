// Serves every Edge Function in ./functions from one process, routing `/<slug>/*` to the
// function's own handler the way self-hosted Edge Functions do. `functions.json` lists what is
// served and each function's `verify_jwt` setting.
import manifest from "./functions.json" with { type: "json" };

interface FunctionEntry {
  readonly entrypoint: string;
  readonly verify_jwt: boolean;
}

type Handler = (request: Request) => Response | Promise<Response>;

const functions: Record<string, FunctionEntry> = manifest.functions;
const handlers = new Map<string, Promise<Handler>>();

const encoder = new TextEncoder();

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function decodeJson(value: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(value)));
}

let jwksCache: Promise<JsonWebKey[]> | undefined;

function fetchJwks(): Promise<JsonWebKey[]> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  if (!supabaseUrl) return Promise.resolve([]);
  jwksCache ??= fetch(new URL("/auth/v1/.well-known/jwks.json", supabaseUrl))
    .then((response) => response.json())
    .then((body: { keys?: JsonWebKey[] }) => body.keys ?? [])
    .catch(() => {
      jwksCache = undefined;
      return [];
    });
  return jwksCache;
}

async function verifySignature(
  algorithm: string,
  keyId: string | undefined,
  signed: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (algorithm === "HS256") {
    const secret = Deno.env.get("SUPABASE_JWT_SECRET");
    if (!secret) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify("HMAC", key, signature, signed);
  }
  const params =
    algorithm === "ES256"
      ? {
          import: { name: "ECDSA", namedCurve: "P-256" },
          verify: { name: "ECDSA", hash: "SHA-256" },
        }
      : algorithm === "RS256"
        ? {
            import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            verify: { name: "RSASSA-PKCS1-v1_5" },
          }
        : undefined;
  if (params === undefined) return false;
  const keys = (await fetchJwks()).filter((jwk) => keyId === undefined || jwk.kid === keyId);
  for (const jwk of keys) {
    const key = await crypto.subtle
      .importKey("jwk", jwk, params.import, false, ["verify"])
      .catch(() => undefined);
    if (key !== undefined && (await crypto.subtle.verify(params.verify, key, signature, signed))) {
      return true;
    }
  }
  return false;
}

/** Returns an error response when the request carries no valid Supabase JWT, otherwise `undefined`. */
async function checkJwt(request: Request): Promise<Response | undefined> {
  const unauthorized = (code: string, message: string) =>
    json({ code, message, msg: message }, 401, { "sb-error-code": code });

  const header = request.headers.get("authorization");
  const [scheme, token] = header?.split(" ") ?? [];
  if (scheme !== "Bearer" || !token) {
    return unauthorized("UNAUTHORIZED_NO_AUTH_HEADER", "Missing authorization header");
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return unauthorized("UNAUTHORIZED_INVALID_JWT_FORMAT", "Invalid JWT format");
  }
  try {
    const header = decodeJson(parts[0]!);
    const payload = decodeJson(parts[1]!);
    const algorithm = String(header.alg);
    if (!["HS256", "ES256", "RS256"].includes(algorithm)) {
      return unauthorized(
        "UNAUTHORIZED_UNSUPPORTED_TOKEN_ALGORITHM",
        `Unsupported JWT algorithm ${algorithm}`,
      );
    }
    const signed = encoder.encode(`${parts[0]}.${parts[1]}`);
    const valid = await verifySignature(
      algorithm,
      typeof header.kid === "string" ? header.kid : undefined,
      signed,
      base64UrlDecode(parts[2]!),
    );
    const expired = typeof payload.exp === "number" && payload.exp * 1000 <= Date.now();
    return valid && !expired ? undefined : unauthorized("UNAUTHORIZED_JWT", "Invalid JWT");
  } catch {
    return unauthorized("UNAUTHORIZED_INVALID_JWT_FORMAT", "Invalid JWT format");
  }
}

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
      if (captured === undefined && typeof exported === "function") captured = exported;
      if (captured === undefined && typeof exported?.fetch === "function") {
        captured = (request) => exported.fetch(request);
      }
    } finally {
      (Deno as { serve: unknown }).serve = originalServe;
    }
    if (captured === undefined) {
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
  if (handler === undefined) {
    handler = load(slug, entry);
    handlers.set(slug, handler);
    // A failed boot is retried on the next request instead of being cached.
    handler.catch(() => handlers.delete(slug));
  }
  return handler;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_internal/health") return json({ message: "ok" }, 200);

    const slug = url.pathname.split("/")[1] ?? "";
    const entry = Object.hasOwn(functions, slug) ? functions[slug] : undefined;
    if (entry === undefined) return json({ message: "Function not found" }, 404);

    if (entry.verify_jwt && request.method !== "OPTIONS") {
      const rejection = await checkJwt(request);
      if (rejection !== undefined) return rejection;
    }

    let handler: Handler;
    try {
      handler = await handlerFor(slug, entry);
    } catch (error) {
      console.error(`[functions] ${slug}:`, error);
      return json(
        { code: "BOOT_ERROR", message: "Function failed to boot (please check logs)" },
        503,
      );
    }
    try {
      return await handler(request);
    } catch (error) {
      console.error(`[functions] ${slug}:`, error);
      return json(
        { code: "WORKER_ERROR", message: "Function exited due to an error (please check logs)" },
        500,
      );
    }
  },
};
