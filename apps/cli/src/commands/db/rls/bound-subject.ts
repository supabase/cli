import { field, value, type Node } from "./policy.ts";

const args = (node: Node | undefined) => node?.fields.get(":args") ?? [];

function textConstant(node: Node | undefined, expected: string) {
  if (
    node?.tag !== "CONST" ||
    value(node, "consttype") !== "25" ||
    value(node, "constisnull") !== "false"
  )
    return false;
  const bytes = node.fields.get(":constvalue")?.slice(1);
  if (!bytes || bytes.length !== expected.length + 4) return false;
  // Postgres stores the byte length shifted by two in a little-endian varlena header.
  const length = bytes.slice(0, 4).map((byte) => Number(byte.tag));
  const payload = bytes.slice(4).map((byte) => Number(byte.tag));
  return (
    length[0] === (expected.length + 4) * 4 &&
    length[1] === 0 &&
    length[2] === 0 &&
    length[3] === 0 &&
    payload.every((byte, index) => byte === expected.charCodeAt(index))
  );
}

function currentSetting(node: Node | undefined, name: string) {
  const values = args(node);
  return (
    node?.tag === "FUNCEXPR" &&
    value(node, "funcid") === "3294" &&
    value(node, "funcresulttype") === "25" &&
    values.length === 2 &&
    textConstant(values[0], name) &&
    values[1]?.tag === "CONST" &&
    value(values[1], "consttype") === "16" &&
    value(values[1], "constisnull") === "false" &&
    values[1].fields
      .get(":constvalue")
      ?.slice(1)
      .map((byte) => byte.tag)
      .join(",") === "1,0,0,0,0,0,0,0"
  );
}

function nullIfSetting(node: Node | undefined, name: string) {
  const values = args(node);
  return (
    node?.tag === "NULLIFEXPR" &&
    value(node, "opno") === "98" &&
    value(node, "opresulttype") === "25" &&
    value(node, "opretset") === "false" &&
    values.length === 2 &&
    currentSetting(values[0], name) &&
    textConstant(values[1], "")
  );
}

function claims(node: Node | undefined) {
  if (
    node?.tag !== "OPEXPR" ||
    value(node, "opno") !== "3477" ||
    value(node, "opresulttype") !== "25"
  )
    return false;
  const values = args(node);
  if (values.length !== 2 || !textConstant(values[1], "sub")) return false;
  const cast = values[0];
  return (
    cast?.tag === "COERCEVIAIO" &&
    value(cast, "resulttype") === "3802" &&
    value(cast, "coerceformat") === "1" &&
    nullIfSetting(field(cast, "arg"), "request.jwt.claims")
  );
}

export function boundSubject(node: Node | undefined): boolean {
  if (node?.tag !== "COERCEVIAIO" || value(node, "resulttype") !== "2950") return false;
  const coalesce = field(node, "arg");
  if (coalesce?.tag !== "COALESCEEXPR" || value(coalesce, "coalescetype") !== "25") return false;
  const values = args(coalesce);
  if (values.length !== 2) return false;
  return nullIfSetting(values[0], "request.jwt.claim.sub") && claims(values[1]);
}
