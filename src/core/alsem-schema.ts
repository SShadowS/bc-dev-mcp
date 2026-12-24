/*
 * The al-sem JSON documents bc-dev-mcp reads, in one place: the schema majors, the joins through
 * their id tables, and the words that are mapped back to the ones the MCP tools already return.
 * One al-sem major at a time: when the pin moves past a schema major, change this file and re-record
 * the fixtures (`bun scripts/record-alsem-fixtures.ts`).
 *
 * WIRE (al-sem 3.1.0): envelope {alsemVersion, kind, schemaVersion, payload, diagnostics}. query and
 * digest 5.0.0 name shared things by id: `r:<n>` in payload.routines, `t:<n>` in payload.tables,
 * `f:<n>` in payload.files, `e:<n>` in the digest's payload.effects. Every line is 1-based
 * (`payload.lineBase: 1`); columns are 0-based.
 */
export const ALSEM_SCHEMA_MAJOR = {
  "query.effects": 5,
  "query.touches": 5,
  digest: 5,
  prove: 2,
  "analyze-report": 2,
} as const;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The row an id names, or a plain Error: a dangling id means the document is not what this reader thinks it is. */
function lookup(payload: Json, table: string, id: unknown): Json {
  const row = obj(payload[table])[String(id)];
  if (row === undefined) throw new Error(`al-sem output names ${table} entry '${String(id)}', which it does not carry`);
  return obj(row);
}

/** al-sem's temp-record words -> the ones the tools return: known(true) | known(false) | parameter-dependent(<0-based>) | unknown. */
export function tempStateOf(word: unknown): string {
  if (word === "temporary") return "known(true)";
  if (word === "not temporary") return "known(false)";
  const parameter = /^caller-dependent \(parameter (\d+)\)$/.exec(String(word))?.[1];
  return parameter ? `parameter-dependent(${Number(parameter) - 1})` : "unknown";
}

/** `Codeunit "Sales-Post"` -> `Codeunit Sales-Post`, the form the tools return. */
export const objectDisplayOf = (display: unknown): string =>
  (str(display) ?? "").replace(/^(\S+) "(.*)"$/, (_m, type: string, name: string) => `${type} ${name.replaceAll('""', '"')}`);

export interface AlSemRoutine {
  display: string;
  objectDisplay: string;
  stableId: string;
}

export function routineOf(payload: Json, id: unknown): AlSemRoutine {
  const r = lookup(payload, "routines", id);
  return { display: str(r["display"]) ?? "", objectDisplay: objectDisplayOf(r["objectDisplay"]), stableId: str(r["stableId"]) ?? "" };
}

export interface QueryEffect {
  op: string;
  operationId?: string;
  /** null = al-sem could not resolve the table (RecordRef, Variant, ...). */
  table: { id: string; name: string | null } | null;
  tempState: string;
  via: string;
  /** Where the operation is written. */
  routine: AlSemRoutine;
  /** `ws:<path>` or `dep:<app id>:<path>`. */
  file: string;
  /** 1-based. */
  line: number;
}

/** The operations of a `query.effects` payload, reads included. */
export function queryEffects(payload: Json): QueryEffect[] {
  const defaultVia = str(obj(payload["defaults"])["via"]) ?? "";
  return arr(payload["effects"]).map(obj).map((e) => {
    const origin = obj(e["origin"]);
    // WIRE: a row whose table is not resolved has no `table` and says so in `tableNotResolved`.
    const table = e["table"] === undefined ? undefined : lookup(payload, "tables", e["table"]);
    return {
      op: str(e["op"]) ?? "",
      ...(str(e["operationId"]) ? { operationId: str(e["operationId"])! } : {}),
      table: table ? { id: str(table["id"]) ?? "", name: str(table["name"]) ?? null } : null,
      tempState: tempStateOf(e["tempState"]),
      via: str(e["via"]) ?? defaultVia,
      routine: routineOf(payload, origin["routine"]),
      file: str(lookup(payload, "files", origin["file"])["file"]) ?? "",
      line: Number(origin["line"]),
    };
  });
}

const WRITE_EFFECTS = new Set(["DB_INSERT", "DB_MODIFY", "DB_DELETE"]);

export interface DigestEffect {
  type: string;
  guarantees: string[];
  /** Tables this effect may persist a write to (null = not resolved); empty for other effects and temporary-only writes. */
  writes: Array<{ id: string; name: string | null } | null>;
}

/** One digest entry's effects, joined with the shared rows. Effects the routine's literal arguments rule out are left out. */
export function digestEffects(payload: Json, entry: Json): DigestEffect[] {
  return arr(entry["effects"]).map(obj).flatMap((ref) => {
    if (ref["status"] === "literal-dead") return [];
    const shared = lookup(payload, "effects", ref["effect"]);
    const type = str(shared["type"]) ?? "";
    const writes: DigestEffect["writes"] = [];
    // The temp state is the root's own: it is on the reference, never on the shared row.
    if (WRITE_EFFECTS.has(type) && tempStateOf(obj(ref["detail"])["tempState"]) !== "known(true)") {
      // WIRE: writes behind one dependency call are one row that lists its tables in `resources`;
      // any other write names its table in `detail`, or none when the table is not resolved.
      const detail = obj(shared["detail"]);
      const listed = arr(shared["resources"]).map(obj);
      for (const r of listed.length > 0 ? listed : [{ id: detail["resourceId"], display: detail["resourceDisplay"] }]) {
        const id = str(r["id"]);
        writes.push(id ? { id, name: str(r["display"]) ?? null } : null);
      }
    }
    return [{ type, guarantees: arr(ref["guarantees"]).map(String), writes }];
  });
}

/** Calls of a digest entry al-sem could not resolve, its dependencies' included. */
export const unresolvedCalls = (entry: Json): number =>
  arr(entry["unresolved"]).length + (Number(obj(entry["unresolvedInDependencies"])["total"]) || 0);
