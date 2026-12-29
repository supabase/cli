import type { OperationId } from "@supabase/api/effect";
import type { SearchHintsInput } from "../../command-internal/search-hints.ts";

/** Where a generated command's input lands in the API request. */
export type ApiCommandBinding =
  | {
      readonly location: "path";
      /** Path parameter name. */
      readonly name: string;
      /** The value comes from the command target (`--project-ref` or the linked project), not a flag. */
      readonly source: "target";
    }
  | {
      readonly location: "path";
      readonly name: string;
      /** The value comes from the command's positional argument. */
      readonly source: "argument";
      /** Name of the positional argument that supplies the value. */
      readonly argument: string;
    }
  | {
      readonly location: "query";
      /** Query parameter name. */
      readonly name: string;
      readonly source: "flag";
      /** Name of the flag that supplies the value. */
      readonly flag: string;
    }
  | {
      readonly location: "body";
      /** Body field name. */
      readonly name: string;
      /** JSON Pointer to the field in the whole request body, e.g. `/data/attributes/schema`. */
      readonly pointer: string;
      readonly source: "flag";
      readonly flag: string;
    };

/** One flag of a generated command, derived from a query parameter or a request body field. */
export interface ApiCommandFlag {
  /** Kebab-case flag name without the leading dashes. */
  readonly name: string;
  /** `json` takes a JSON value for a body field that is not a scalar or an array of scalars. */
  readonly type: "string" | "boolean" | "json";
  readonly choices?: readonly string[];
  readonly repeatable: boolean;
  readonly required: boolean;
  /** A body field reviewed as a secret; its value is never echoed or recorded. */
  readonly sensitive?: true;
  readonly description?: string;
}

/** What `--wait` polls after a change and when it is done. */
export interface ApiCommandWait {
  /** Operation id of the read operation to poll; the command's own when it polls itself. */
  readonly read: string;
  /** Read parameter name to JSON pointer into the change response. */
  readonly params: Readonly<Record<string, string>>;
  /** JSON pointer to the status in the read response. */
  readonly status: string;
  readonly succeeded: readonly string[];
  readonly failed: readonly string[];
  /** JSON pointer to the failure reason in the read response. */
  readonly error?: string;
}

/** A generated command as plain data; the runtime turns each entry into a CLI command. */
export interface ApiCommandEntry {
  /** Noun, optional sub-groups and the method, e.g. `["warehouse", "enable"]`. */
  readonly command: readonly string[];
  /** Kebab-case operation id from the OpenAPI spec. */
  readonly operationId: string;
  /** Key of the operation in the typed client's `operationDefinitions`. */
  readonly definition: OperationId;
  readonly summary: string;
  readonly description?: string;
  readonly readOnly: boolean;
  /** Show the API description as impact details before hosted consent. */
  readonly confirmDescription?: true;
  /** Request body: an envelope that wraps the fields in `data.attributes`. */
  readonly body?: {
    readonly contentType: "application/json";
    /** The envelope's `data.type` value. */
    readonly type: string;
  };
  /** The positional argument that carries the operation's one non-`ref` path parameter. */
  readonly argument?: {
    readonly name: string;
    readonly description?: string;
  };
  /** Concrete invocation examples maintained by the CLI command policy. */
  readonly examples?: readonly { readonly command: string; readonly description: string }[];
  /** Search hints maintained by the CLI command policy; they annotate the command and change no help. */
  readonly searchHints?: SearchHintsInput;
  /** Search hints for single flags, by flag name, maintained by the CLI command policy. */
  readonly flagSearchHints?: Readonly<Record<string, SearchHintsInput>>;
  readonly flags: readonly ApiCommandFlag[];
  readonly bindings: readonly ApiCommandBinding[];
  readonly wait?: ApiCommandWait;
}

/** The operation a wait polls: a generated command's entry or a hidden {@link ApiPollTarget}. */
export type ApiPollRead = Pick<ApiCommandEntry, "operationId" | "definition" | "summary">;

/** A response-linked read used for polling without registering a CLI command. */
export interface ApiPollTarget extends ApiPollRead {
  /** Operation id of the generated command that inspects the state after a failed or timed-out wait. */
  readonly inspect: string;
}

export const DEFAULT_WAIT_TIMEOUT = "10m";

/** A command's `--wait`: the wait declared on its entry and the entry of the operation it polls. */
export interface ResolvedWait {
  readonly wait: ApiCommandWait;
  readonly readEntry: ApiPollRead;
  readonly statusEntry: ApiCommandEntry;
}
