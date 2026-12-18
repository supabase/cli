import { Option, Schema } from "effect";
type Parser = typeof import("@libpg-query/parser");
const expression = Schema.Struct({
  PLpgSQL_expr: Schema.Struct({ query: Schema.String, parseMode: Schema.Literal(2) }),
});
const variable = Schema.Struct({
  PLpgSQL_var: Schema.Struct({
    refname: Schema.String,
    lineno: Schema.optional(Schema.Finite),
    datatype: Schema.Struct({ PLpgSQL_type: Schema.Struct({ typname: Schema.String }) }),
    default_val: Schema.optional(expression),
  }),
});
const block = Schema.Struct({
  plpgsql_funcs: Schema.Tuple([
    Schema.Struct({
      PLpgSQL_function: Schema.Struct({
        datums: Schema.Array(variable),
        action: Schema.Struct({
          PLpgSQL_stmt_block: Schema.Struct({
            lineno: Schema.Finite,
            body: Schema.Tuple([
              Schema.Struct({
                PLpgSQL_stmt_return: Schema.Struct({ lineno: Schema.Finite, expr: expression }),
              }),
            ]),
          }),
        }),
      }),
    }),
  ]),
});

export function parseReturn(parser: Parser, source: string) {
  if (source.includes("$rls_body$")) return undefined;
  const tree = parser.parsePlPgSQLSync(
    `create function f() returns boolean language plpgsql as $rls_body$${source}$rls_body$`,
  );
  const parsed = Schema.decodeUnknownOption(block)(tree, { onExcessProperty: "error" });
  if (Option.isNone(parsed)) return undefined;
  const { datums, action } = parsed.value.plpgsql_funcs[0].PLpgSQL_function;
  if (datums[0]?.PLpgSQL_var.refname !== "found") return undefined;
  const query = action.PLpgSQL_stmt_block.body[0].PLpgSQL_stmt_return.expr.PLpgSQL_expr.query;
  return { query, locals: datums.slice(1).map((d) => d.PLpgSQL_var) };
}
