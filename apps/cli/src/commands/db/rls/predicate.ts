import type { Column } from "./catalog.ts";

export type Truth = boolean | null;
export type Predicate =
  | { kind: "constant"; value: Truth }
  | { kind: "boolean" | "subject" | "role" | "null_column"; column: Column }
  | { kind: "and" | "or" | "coalesce"; terms: readonly Predicate[] }
  | { kind: "case"; test: Predicate; yes: Predicate; no: Predicate }
  | { kind: "not"; arg: Predicate }
  | { kind: "is"; arg: Predicate; value: Truth };

export const negate = (arg: Predicate): Predicate => ({ kind: "not", arg });
export const constant = (value: Truth): Predicate => ({ kind: "constant", value });

export const evaluate = (
  p: Predicate,
  values: ReadonlyMap<number, Truth>,
  anonymous = false,
): Truth => {
  switch (p.kind) {
    case "constant":
      return p.value;
    case "null_column":
      return values.get(p.column.num) === null;
    case "subject":
      return anonymous ? null : (values.get(p.column.num) ?? null);
    case "role":
    case "boolean":
      return values.get(p.column.num) ?? null;
    case "is":
      return evaluate(p.arg, values, anonymous) === p.value;
    case "not": {
      const value = evaluate(p.arg, values, anonymous);
      return value === null ? null : !value;
    }
    case "case":
      return evaluate(
        evaluate(p.test, values, anonymous) === true ? p.yes : p.no,
        values,
        anonymous,
      );
    case "coalesce":
      for (const term of p.terms) {
        const value = evaluate(term, values, anonymous);
        if (value !== null) return value;
      }
      return null;
    case "and":
    case "or": {
      const decisive = p.kind === "or";
      let result: Truth = !decisive;
      for (const term of p.terms) {
        const value = evaluate(term, values, anonymous);
        if (value === decisive) return decisive;
        if (value === null) result = null;
      }
      return result;
    }
  }
};

export const atoms = (p: Predicate): Column[] => {
  switch (p.kind) {
    case "is":
    case "not":
      return atoms(p.arg);
    case "case":
      return [p.test, p.yes, p.no].flatMap(atoms);
    case "and":
    case "or":
    case "coalesce":
      return p.terms.flatMap(atoms);
    case "constant":
      return [];
    default:
      return [p.column];
  }
};

// A UUID or name can only be compared with its single identity input in this fragment.
// Its observable states are equal, different and SQL NULL. Boolean columns use the same domain.
export function classify(
  gate: Predicate,
  expected: Predicate | undefined,
  anonymous: boolean,
  supabase: boolean,
) {
  const inputs = new Map(
    [...atoms(gate), ...(expected ? atoms(expected) : [])].map((c) => [c.num, c]),
  );
  if (inputs.size > 9) return "budget";
  const columns = [...inputs.values()];
  const values = new Map<number, Truth>();
  let admitted = false;
  for (let i = 0; i < 3 ** columns.length; i++) {
    let n = i;
    let linked = false;
    for (const c of columns) {
      const v = [false, true, null][n % 3] ?? null;
      values.set(c.num, v);
      if (v === true && (supabase ? !anonymous && c.type === 2950 : c.type === 19)) linked = true;
      n = Math.floor(n / 3);
    }
    if (evaluate(gate, values, anonymous) !== true) continue;
    admitted = true;
    if (expected ? evaluate(expected, values, anonymous) !== true : !linked) return { values };
  }
  return admitted ? "within" : "closed";
}

export function evidence(p: Predicate): { condition: string; column?: string } {
  switch (p.kind) {
    case "constant":
      return { condition: p.value === true ? "always_true" : "never_true" };
    case "null_column":
      return { condition: "is_null", column: p.column.name };
    case "boolean":
      return { condition: "is_true", column: p.column.name };
    case "subject":
      return { condition: "subject_match", column: p.column.name };
    case "role":
      return { condition: "role_match", column: p.column.name };
    case "is":
      if (p.arg.kind === "boolean" && p.value === true) return evidence(p.arg);
  }
  return { condition: "expression" };
}
