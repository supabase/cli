import { Effect, Exit, Layer } from "effect";
import { it } from "@effect/vitest";
import { describe, expect } from "vitest";

import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import { DebugLogger } from "../../../shared/output/debug-logger.service.ts";
import type { PgDeltaNextDiagnostic } from "./pgdelta-next-adapter.service.ts";
import {
  PG_DELTA_NEXT_ROUTINE_BODY_CODES,
  PG_DELTA_NEXT_SCHEMA_SCOPE_EXCLUDED_CODE,
  PG_DELTA_NEXT_SKIPPED_STATEMENT_CODE,
  pgDeltaNextDiagnosticMessage,
  pgDeltaNextDiagnosticReport,
  pgDeltaNextFeedbackInvitation,
  reportPgDeltaNextDiagnostics,
} from "./pgdelta-next-diagnostics.ts";

const unmodeled = (
  kind: unknown,
  overrides: Partial<PgDeltaNextDiagnostic> = {},
): PgDeltaNextDiagnostic => ({
  origin: "desired",
  code: "unmodeled_kind",
  severity: "warning",
  subject: "object:public.unsupported",
  message: "object kind is not modeled",
  context: { kind },
  ...overrides,
});

const debugLayer = (messages: string[]) =>
  Layer.succeed(DebugLogger, {
    debug: (message) => Effect.sync(() => messages.push(message)),
    http: () => Effect.void,
  });

describe("pg-delta next diagnostic coverage policy", () => {
  it.effect("summarizes unmodeled kinds and routes nonfatal diagnostic detail to debug", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "diff",
        [
          unmodeled("text search configuration"),
          unmodeled("statistics object"),
          {
            origin: "source",
            code: "dangling_edge",
            severity: "warning",
            subject: "role:postgres",
            message: "edge references a fact not in the base",
          },
        ],
        false,
      );

      expect(out.messages.filter(({ type }) => type === "warn")).toHaveLength(1);
      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "pg-delta does not manage these PostgreSQL object kinds: statistics object, text search configuration. Changes to these objects are omitted from the generated database diff.",
      });
      expect(out.messages.some(({ message }) => message.includes("dangling_edge"))).toBe(false);
      expect(debugMessages).toHaveLength(3);
      expect(debugMessages).toContain(
        "pg-delta next diagnostic: origin=source code=dangling_edge subject=role:postgres message=edge references a fact not in the base",
      );
      const invitations = out.messages.filter(({ message }) =>
        message.startsWith("Request pg-delta support:"),
      );
      expect(invitations).toHaveLength(1);
      expect(invitations[0]?.message).toContain("statistics object, text search configuration");
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it.effect("renders coverage diagnostics and then fails in strict mode", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      const exit = yield* reportPgDeltaNextDiagnostics(
        "declarativePlan",
        [unmodeled("text search configuration")],
        true,
      ).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "pg-delta next diagnostic: origin=desired code=unmodeled_kind subject=object:public.unsupported message=object kind is not modeled",
      });
      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "pg-delta does not manage these PostgreSQL object kinds: text search configuration. Strict coverage is enabled, so the operation will stop.",
      });
      expect(debugMessages).toEqual([]);
      expect(out.messages.some(({ message }) => message.includes("supabase issue feature"))).toBe(
        true,
      );
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  const skippedStatement = (file: string, statement: string): PgDeltaNextDiagnostic => ({
    origin: "declarativeLoad",
    code: PG_DELTA_NEXT_SKIPPED_STATEMENT_CODE,
    severity: "warning",
    subject: file,
    message: `pg-delta could not load a declarative schema statement from ${file}: ${statement}`,
    context: { file, statement },
  });

  it.effect("warns about skipped declarative statements without leaking their SQL", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "declarativePlan",
        [
          skippedStatement("roles.sql", "create role app password 's3cret'"),
          skippedStatement("roles.sql", "alter role app set search_path = public"),
        ],
        false,
      );

      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "pg-delta could not load 2 declarative schema statements in roles.sql. Changes to these objects are omitted from the declarative migration plan.",
      });
      expect(out.messages.some(({ message }) => message.includes("s3cret"))).toBe(false);
      expect(debugMessages.some((message) => message.includes("s3cret"))).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  const routineBody = (code: string, subject: string, message: string): PgDeltaNextDiagnostic => ({
    origin: "declarativeLoad",
    code,
    severity: "warning",
    subject,
    message,
    context: { sqlstate: "42703" },
  });

  it.effect(
    "warns about invalid or unvalidated routine bodies without --debug, keeping platform routines debug-only",
    () => {
      const out = mockOutput();
      const debugMessages: string[] = [];
      expect([...PG_DELTA_NEXT_ROUTINE_BODY_CODES]).toEqual([
        "invalid_routine_body",
        "routine_body_not_validated",
      ]);
      return Effect.gen(function* () {
        yield* reportPgDeltaNextDiagnostics(
          "declarativePlan",
          [
            routineBody("invalid_routine_body", "function:public.f()", 'column "x" does not exist'),
            routineBody("routine_body_not_validated", "function:public.g()", "check did not run"),
            routineBody("invalid_seeded_routine_body", "function:auth.uid()", "platform body"),
          ],
          false,
        );

        expect(out.messages.filter(({ type }) => type === "warn")).toEqual([
          {
            type: "warn",
            message:
              'pg-delta next diagnostic: origin=declarativeLoad code=invalid_routine_body subject=function:public.f() message=column "x" does not exist',
          },
          {
            type: "warn",
            message:
              "pg-delta next diagnostic: origin=declarativeLoad code=routine_body_not_validated subject=function:public.g() message=check did not run",
          },
          {
            type: "warn",
            message:
              "2 function bodies are invalid or could not be validated. Postgres accepts routines with check_function_bodies off, so a bad body only fails when the routine runs. Rerun with --strict-function-bodies to fail instead.",
          },
        ]);
        expect(debugMessages).toEqual([
          "pg-delta next diagnostic: origin=declarativeLoad code=invalid_seeded_routine_body subject=function:auth.uid() message=platform body",
        ]);
      }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
    },
  );

  const scopeExcluded = (subject: string): PgDeltaNextDiagnostic => ({
    origin: "plan",
    code: PG_DELTA_NEXT_SCHEMA_SCOPE_EXCLUDED_CODE,
    severity: "warning",
    subject,
    message: `${subject} belongs to no schema, so the --schema filter left its changes out`,
    context: { kind: subject.split(":")[0], schemas: ["public"] },
  });

  it.effect("warns about objects a --schema run left out, even in strict coverage", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "declarativePlan",
        [scopeExcluded("role:app_admin"), scopeExcluded("eventTrigger:log_ddl")],
        true,
      );

      // `db diff -s public > migration.sql` must not capture the warning: text mode
      // writes it to stderr, never to stdout.
      expect(out.stderrText).toBe(
        "The --schema filter left out changes to 2 objects that belong to no schema: eventTrigger:log_ddl, role:app_admin. Changes to these objects are omitted from the declarative migration plan. Run without --schema to include them.\n",
      );
      expect(out.stdoutText).toBe("");
      expect(out.messages.filter((message) => message.type === "warn")).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it.effect("sends the verbose scope detail to stderr and uses the singular for one object", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "declarativePlan",
        [scopeExcluded("role:app_admin")],
        false,
        true,
        true,
      );

      expect(out.stderrText).toBe(
        "pg-delta next diagnostic: origin=plan code=schema_scope_excluded subject=role:app_admin message=role:app_admin belongs to no schema, so the --schema filter left its changes out\n" +
          "The --schema filter left out changes to 1 object that belongs to no schema: role:app_admin. Changes to these objects are omitted from the declarative migration plan. Run without --schema to include them.\n",
      );
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it.effect("keeps the scope warning a structured warning outside text mode", () => {
    const out = mockOutput({ format: "json" });
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "declarativePlan",
        [scopeExcluded("role:app_admin")],
        false,
      );

      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "The --schema filter left out changes to 1 object that belongs to no schema: role:app_admin. Changes to these objects are omitted from the declarative migration plan. Run without --schema to include them.",
      });
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it.effect("always renders and fails error diagnostics", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      const exit = yield* reportPgDeltaNextDiagnostics(
        "declarativeExport",
        [
          {
            origin: "export",
            code: "extraction_failed",
            severity: "error",
            message: "catalog query failed",
          },
        ],
        false,
      ).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.messages).toContainEqual({
        type: "error",
        message:
          "pg-delta next diagnostic: origin=export code=extraction_failed message=catalog query failed",
      });
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it.effect("renders every diagnostic with full detail when pg-delta debug is enabled", () => {
    const out = mockOutput();
    const debugMessages: string[] = [];
    return Effect.gen(function* () {
      yield* reportPgDeltaNextDiagnostics(
        "diff",
        [
          {
            origin: "source",
            code: "dangling_edge",
            severity: "warning",
            subject: "role:postgres",
            message: "edge references a fact not in the base",
          },
          {
            origin: "declarativeLoad",
            code: "invalid_routine_body",
            severity: "info",
            message: "routine body failed validation",
          },
        ],
        false,
        true,
        true,
      );

      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "pg-delta next diagnostic: origin=source code=dangling_edge subject=role:postgres message=edge references a fact not in the base",
      });
      expect(out.messages).toContainEqual({
        type: "info",
        message:
          "pg-delta next diagnostic: origin=declarativeLoad code=invalid_routine_body message=routine body failed validation",
      });
      expect(debugMessages).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(out.layer, debugLayer(debugMessages))));
  });

  it("classifies all upstream coverage codes and aggregates arbitrary kinds safely", () => {
    const report = pgDeltaNextDiagnosticReport(
      [
        unmodeled("z future kind"),
        unmodeled("a future kind"),
        unmodeled("a future kind"),
        unmodeled("line\nbreak"),
        {
          origin: "snapshot",
          code: "unresolved_security_label",
          severity: "info",
          message: "provider was not resolved",
          context: { kind: 42 },
        },
        {
          origin: "declarativeDrift",
          code: "unmodeled_drift",
          severity: "warning",
          message: "desired object is absent from the target",
        },
      ],
      true,
    );

    expect(report.coverage).toHaveLength(6);
    expect(report.blocking).toEqual(report.coverage);
    expect(report.unmodeledKinds).toEqual(["a future kind", "line break", "z future kind"]);
  });

  it("omits an unknown subject and keeps feedback free of diagnostic details", () => {
    expect(
      pgDeltaNextDiagnosticMessage({
        origin: "source",
        code: "unmodeled_kind",
        severity: "warning",
        subject: "unknown",
        message: "private diagnostic message",
        context: { kind: "operator class" },
      }),
    ).not.toContain("subject=");

    const invitation = pgDeltaNextFeedbackInvitation(["operator class"]);
    expect(invitation).toContain("operator class");
    expect(invitation).not.toContain("private diagnostic message");
    expect(invitation).not.toContain("subject");
    expect(invitation).not.toContain("public.");
    expect(pgDeltaNextFeedbackInvitation(["user's future kind"])).toContain(
      `user'"'"'s future kind`,
    );
  });
});
