import type { ServiceEndpoint } from "../../src/services/Recipe.ts";

/** The host to dial for an HTTP-readiness endpoint. */
export const httpHost = (endpoint: ServiceEndpoint): string => endpoint.host ?? "127.0.0.1";
