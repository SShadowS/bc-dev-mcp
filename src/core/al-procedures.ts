import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { AL_OBJECT_TYPE, discoverTests } from "./al-objects";
import { upperInvariantUtf16 } from "./al-identifiers";
import { BcDevError } from "./agent-errors";
import { readSymbolReference } from "./symbol-reference";

interface Token {
  text: string;
  lower: string;
  line: number;
  kind: "word" | "quotedIdentifier" | "number" | "symbol";
}

interface ObjectSpan {
  objectType: number;
  typeName: string;
  objectId: number;
  name: string;
  start: number;
  open: number;
  close: number;
}

interface SymbolIdentity {
  id: number;
  name: string;
  namespace: string;
  local: boolean;
}

interface DependencySymbol {
  kind: string;
  name: string;
  namespace: string;
  id: number;
}

interface ResolutionContext {
  namespace: string;
  usings: string[];
  aliases: Map<string, string>;
}

interface PreparedSource {
  file: string;
  source: string;
  context: ResolutionContext;
  semanticDirectiveLines: number[];
  complete: boolean;
  warnings: string[];
}

interface CachedPackageSymbols {
  mtimeMs: number;
  size: number;
  symbols: DependencySymbol[];
}

export class AlProcedureDiscoveryCache {
  readonly packages = new Map<string, CachedPackageSymbols>();
}

export interface AlTypeRef {
  navTypeKind: number | null;
  symbolKind: number;
  length?: number;
  subtypeKind?: string;
  subtypeName?: string;
  subtypeId?: number;
  typeArguments?: AlTypeRef[];
  unresolved?: string;
}

export interface ParsedParameter {
  isVar: boolean;
  type: AlTypeRef;
}

export interface AlProcedureIdentity {
  objectType: number;
  objectId: number;
  objectName: string;
  name: string;
  file: string;
  relativeFile: string;
  startLine: number;
  endLine: number;
  methodId: number | null;
  identityWarning?: string;
  /** Compiler identity inputs retained for deterministic verification; not exposed by MCP output schemas. */
  signature: { returnType: AlTypeRef; parameters: ParsedParameter[]; eventLike: boolean };
}

export interface AlUnsupportedExecutable {
  objectType: number;
  objectId: number;
  objectName: string;
  kind: "trigger";
  name: string;
  file: string;
  relativeFile: string;
  startLine: number;
  endLine: number;
  warning: string;
}

/**
 * Code lines that belong to no procedure and no trigger — object and field properties, field and
 * control declarations, global variables, the object header, and file-level `namespace`/`using`
 * declarations or semantic preprocessor directives (reported with null object identity when they
 * sit outside an object). They carry no method identity, so procedure coverage can never prove a
 * change to them was exercised.
 */
export interface AlUnattributedCode {
  objectType: number | null;
  objectId: number | null;
  objectName: string | null;
  file: string;
  relativeFile: string;
  lines: number[];
}

export interface AlProcedureDiscoveryResult {
  procedures: AlProcedureIdentity[];
  unsupportedExecutables: AlUnsupportedExecutable[];
  unattributedCode: AlUnattributedCode[];
  warnings: string[];
  complete: boolean;
}

interface ParsedProcedure {
  unresolvedParameters?: boolean;
  object: ObjectSpan;
  name: string;
  startLine: number;
  endLine: number;
  parameters: ParsedParameter[];
  returnType: AlTypeRef;
  eventLike: boolean;
}

interface ParsedUnsupportedExecutable {
  object: ObjectSpan;
  kind: "trigger";
  name: string;
  startLine: number;
  endLine: number;
  warning: string;
}

interface ParsedUnattributedCode {
  object: ObjectSpan | null;
  lines: number[];
}

const SKIP_DIRS = new Set([".alpackages", ".git", ".vscode", "node_modules"]);
const ACCESS = new Set(["local", "internal", "protected"]);
const OBJECT_KEYWORDS = new Set([...Object.keys(AL_OBJECT_TYPE), "interface"]);
const RETURN_VALUE_MASK = 524288;

// WIRE: NavTypeKind numeric values are emitted into AL method IDs. Values and the
// ReturnValuesAddedForRuntimeVersion7 mask come from AL Development Tools 17.0.34.45391,
// Microsoft.Dynamics.Nav.CodeAnalysis.NavTypeKind and NavTypeExtensions.
const NAV_TYPE: Record<string, number> = {
  none: 0,
  array: 1,
  boolean: 12451842,
  byte: 3014659,
  char: 3014660,
  integer: 12451845,
  biginteger: 12451846,
  decimal: 12451847,
  option: 12451848,
  text: 16646153,
  code: 16646154,
  textconst: 2228235,
  label: 2228236,
  datetime: 12451853,
  time: 12451854,
  date: 12451855,
  dateformula: 12451856,
  duration: 12451857,
  guid: 12451858,
  enum: 12451896,
  notification: 917539,
  recordid: 12451880,
  recordref: 917545,
  fieldref: 917546,
  keyref: 917547,
  tablefilter: 11534380,
  instream: 917549,
  outstream: 917550,
  bigtext: 3014703,
  blob: 3145776,
  variant: 917554,
  dotnet: 393268,
  media: 11534389,
  mediaset: 11534390,
  file: 393296,
  filterpagebuilder: 917585,
  dialog: 131154,
  sessionsettings: 917587,
  jsontoken: 917594,
  jsonobject: 917595,
  jsonarray: 917596,
  jsonvalue: 917597,
  httpclient: 917598,
  httprequestmessage: 917599,
  httpresponsemessage: 917600,
  httpheaders: 917601,
  httpcontent: 917602,
  textbuilder: 917603,
  record: 917604,
  codeunit: 917605,
  page: 917606,
  report: 917607,
  xmlport: 917608,
  query: 917609,
  list: 917710,
  dictionary: 917711,
  version: 917713,
  moduleinfo: 917714,
  moduledependencyinfo: 917715,
  errorinfo: 917720,
  interface: 917722,
  datatransfer: 917735,
  secrettext: 917737,
  fileupload: 917739,
  cookie: 917740,
  testpage: 393289,
  testrequestpage: 262216,
};

const SYMBOL_KIND: Record<string, number> = {
  named: 2,
  table: 10,
  codeunit: 11,
  page: 12,
  report: 13,
  query: 14,
  xmlport: 15,
  enum: 22,
  interface: 25,
  testpage: 70,
  testrequestpage: 73,
  record: 90,
  dotnet: 114,
};

const SUBTYPE_KIND = new Set([
  "table", "testrequestpage", "testpage", "record", "codeunit", "page", "xmlport",
  "query", "dotnet", "list", "dictionary", "interface", "enum",
]);

const RETURN_VALUE_TYPES = new Set([
  "table", "testrequestpage", "testpage", "file", "notification", "recordref", "fieldref",
  "keyref", "instream", "outstream", "variant", "filterpagebuilder", "sessionsettings", "httpclient",
  "httprequestmessage", "httpresponsemessage", "httpcontent", "record", "codeunit", "page", "report",
  "xmlport", "query", "list", "dictionary", "interface", "notificationscope", "dateformula", "recordid",
]);

class SubtypeCatalog {
  private qualified = new Map<string, SymbolIdentity[]>();
  private simple = new Map<string, SymbolIdentity[]>();

  add(kind: string, name: string, id: number, local: boolean, namespace = ""): void {
    const normalizedNamespace = namespace.replace(/^\.+|\.+$/g, "");
    const identity = { id, name, namespace: normalizedNamespace, local };
    const qualifiedName = normalizedNamespace === "" ? name : `${normalizedNamespace}.${name}`;
    this.addTo(this.qualified, `${kind}|${qualifiedName.toLowerCase()}`, identity);
    this.addTo(this.simple, `${kind}|${name.toLowerCase()}`, identity);
  }

  private addTo(target: Map<string, SymbolIdentity[]>, key: string, identity: SymbolIdentity): void {
    const values = target.get(key) ?? [];
    if (!values.some((value) =>
      value.id === identity.id && value.name === identity.name && value.namespace === identity.namespace && value.local === identity.local)) {
      values.push(identity);
      target.set(key, values);
    }
  }

  private unique(values: SymbolIdentity[]): SymbolIdentity | null {
    const identities = new Set(values.map((value) =>
      `${value.namespace.toLowerCase()}|${value.name.toLowerCase()}|${value.id}`));
    return identities.size === 1 ? values[0]! : null;
  }

  resolve(kind: string, rawName: string, context: ResolutionContext): SymbolIdentity | null {
    const name = rawName.replace(/^"|"$/g, "");
    const segments = name.split(".");
    const alias = context.aliases.get(segments[0]!.toLowerCase());
    const explicitName = alias === undefined ? name : [alias, ...segments.slice(1)].join(".");
    if (segments.length > 1) {
      return this.unique(this.qualified.get(`${kind}|${explicitName.toLowerCase()}`) ?? []);
    }

    const scopedNames = [
      ...(context.namespace === "" ? [] : [`${context.namespace}.${name}`]),
      ...context.usings.map((using) => `${using}.${name}`),
      name,
    ];
    for (const scopedName of scopedNames) {
      const values = this.qualified.get(`${kind}|${scopedName.toLowerCase()}`) ?? [];
      if (values.length > 0) return this.unique(values);
    }
    return this.unique(this.simple.get(`${kind}|${name.toLowerCase()}`) ?? []);
  }

  dependencySymbols(): DependencySymbol[] {
    const result: DependencySymbol[] = [];
    for (const [key, values] of this.qualified) {
      const kind = key.slice(0, key.indexOf("|"));
      for (const value of values) result.push({ kind, name: value.name, namespace: value.namespace, id: value.id });
    }
    return result;
  }
}

interface ConditionalFrame {
  parentActive: boolean;
  active: boolean;
  branchTaken: boolean;
  elseSeen: boolean;
  line: number;
}

function evaluatePreprocessorExpression(expression: string, symbols: Set<string>): boolean | null {
  const tokens: string[] = [];
  for (let cursor = 0; cursor < expression.length;) {
    if (/\s/.test(expression[cursor]!)) { cursor++; continue; }
    const match = /^(?:\(|\)|[A-Za-z_][A-Za-z0-9_]*)/.exec(expression.slice(cursor));
    if (!match) return null;
    tokens.push(match[0]!);
    cursor += match[0]!.length;
  }
  let index = 0;
  const parsePrimary = (): boolean | null => {
    const token = tokens[index];
    if (token === undefined) return null;
    if (token === "(") {
      index++;
      const value = parseOr();
      if (value === null || tokens[index] !== ")") return null;
      index++;
      return value;
    }
    if (!/^[A-Za-z_]/.test(token)) return null;
    index++;
    if (token.toLowerCase() === "true") return true;
    if (token.toLowerCase() === "false") return false;
    return symbols.has(token.toUpperCase());
  };
  const parseUnary = (): boolean | null => {
    const token = tokens[index]?.toLowerCase();
    if (token === "not") {
      index++;
      const value = parseUnary();
      return value === null ? null : !value;
    }
    return parsePrimary();
  };
  const parseAnd = (): boolean | null => {
    let value = parseUnary();
    if (value === null) return null;
    while (tokens[index]?.toLowerCase() === "and") {
      index++;
      const right = parseUnary();
      if (right === null) return null;
      value = value && right;
    }
    return value;
  };
  function parseOr(): boolean | null {
    let value = parseAnd();
    if (value === null) return null;
    while (tokens[index]?.toLowerCase() === "or") {
      index++;
      const right = parseAnd();
      if (right === null) return null;
      value = value || right;
    }
    return value;
  }
  const value = parseOr();
  return value !== null && index === tokens.length ? value : null;
}

function scanPreprocessorLine(line: string, initial: boolean): { inBlock: boolean; hasCode: boolean } {
  let inBlock = initial;
  let hasCode = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (inBlock) {
      if (ch === "*" && next === "/") { inBlock = false; i++; }
      continue;
    }
    if (inSingle) {
      hasCode = true;
      if (ch === "'" && next === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      hasCode = true;
      if (ch === '"' && next === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") { inBlock = true; i++; continue; }
    if (ch === "'") { inSingle = true; hasCode = true; }
    else if (ch === '"') { inDouble = true; hasCode = true; }
    else if (!/\s/.test(ch)) hasCode = true;
  }
  return { inBlock, hasCode };
}

function preprocessSource(
  source: string,
  symbols: Set<string>,
): { source: string; semanticDirectiveLines: number[]; complete: boolean; warnings: string[] } {
  const lines = source.split(/\r?\n/);
  const output: string[] = [];
  const stack: ConditionalFrame[] = [];
  const warnings: string[] = [];
  const semanticDirectiveLines: number[] = [];
  const activeSymbols = new Set(symbols);
  let inBlockComment = false;
  let seenCode = false;
  const currentActive = () => stack.at(-1)?.active ?? true;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    const activeBeforeLine = currentActive();
    const directive = inBlockComment ? null : /^\s*#\s*([A-Za-z]+)\b(.*)$/.exec(line);
    if (directive) {
      const name = directive[1]!.toLowerCase();
      const expression = directive[2]!.trim();
      if (["if", "elif", "elseif", "else", "endif", "define", "undef"].includes(name)) {
        semanticDirectiveLines.push(lineNumber);
      }
      if (name === "if") {
        const condition = evaluatePreprocessorExpression(expression, activeSymbols);
        if (condition === null) warnings.push(`line ${lineNumber}: unsupported #if expression '${expression}'`);
        const parentActive = currentActive();
        stack.push({
          parentActive,
          active: parentActive && condition === true,
          branchTaken: condition === true,
          elseSeen: false,
          line: lineNumber,
        });
      } else if (name === "elif" || name === "elseif") {
        const frame = stack.at(-1);
        const condition = evaluatePreprocessorExpression(expression, activeSymbols);
        if (!frame || frame.elseSeen) warnings.push(`line ${lineNumber}: unmatched #${name}`);
        else {
          if (condition === null) warnings.push(`line ${lineNumber}: unsupported #${name} expression '${expression}'`);
          frame.active = frame.parentActive && !frame.branchTaken && condition === true;
          frame.branchTaken ||= condition === true;
        }
      } else if (name === "else") {
        const frame = stack.at(-1);
        if (!frame || frame.elseSeen || expression !== "") warnings.push(`line ${lineNumber}: unmatched #else`);
        else {
          frame.active = frame.parentActive && !frame.branchTaken;
          frame.branchTaken = true;
          frame.elseSeen = true;
        }
      } else if (name === "endif") {
        if (stack.length === 0 || expression !== "") warnings.push(`line ${lineNumber}: unmatched #endif`);
        else stack.pop();
      } else if (name === "define" || name === "undef") {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(expression)) {
          warnings.push(`line ${lineNumber}: invalid #${name} symbol '${expression}'`);
        } else if (seenCode) {
          warnings.push(`line ${lineNumber}: #${name} must appear before the first AL token`);
        } else if (currentActive()) {
          if (name === "define") activeSymbols.add(expression.toUpperCase());
          else activeSymbols.delete(expression.toUpperCase());
        }
      } else if (!["region", "endregion", "pragma"].includes(name)) {
        warnings.push(`line ${lineNumber}: unsupported preprocessor directive #${name}`);
      }
      output.push("");
    } else {
      output.push(currentActive() ? line : "");
    }
    if (!directive && activeBeforeLine) {
      const scanned = scanPreprocessorLine(line, inBlockComment);
      inBlockComment = scanned.inBlock;
      seenCode ||= scanned.hasCode;
    }
  }
  for (const frame of stack) warnings.push(`line ${frame.line}: #if has no matching #endif`);
  return {
    source: output.join("\n"),
    semanticDirectiveLines,
    complete: warnings.length === 0,
    warnings,
  };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  for (let i = 0; i < source.length;) {
    const ch = source[i]!;
    if (ch === "\n") { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < source.length) {
        if (source[i] === "\n") line++;
        if (source[i] === "'" && source[i + 1] === "'") { i += 2; continue; }
        if (source[i] === "'") { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '"') {
      const startLine = line;
      let value = "";
      i++;
      while (i < source.length) {
        if (source[i] === '"' && source[i + 1] === '"') { value += '"'; i += 2; continue; }
        if (source[i] === '"') { i++; break; }
        if (source[i] === "\n") line++;
        value += source[i]!;
        i++;
      }
      tokens.push({ text: value, lower: value.toLowerCase(), line: startLine, kind: "quotedIdentifier" });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i++;
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      const text = source.slice(start, i);
      tokens.push({ text, lower: text.toLowerCase(), line, kind: "word" });
      continue;
    }
    if (/\d/.test(ch)) {
      const start = i++;
      while (i < source.length && /[0-9.]/.test(source[i]!)) i++;
      const text = source.slice(start, i);
      tokens.push({ text, lower: text, line, kind: "number" });
      continue;
    }
    tokens.push({ text: ch, lower: ch, line, kind: "symbol" });
    i++;
  }
  return tokens;
}

function isKeyword(token: Token | undefined, keyword: string): boolean {
  return token?.kind === "word" && token.lower === keyword;
}

function isIdentifier(token: Token | undefined): boolean {
  return token?.kind === "word" || token?.kind === "quotedIdentifier";
}

function matching(tokens: Token[], start: number, open: string, close: string, limit = tokens.length): number {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    if (tokens[i]!.text === open) depth++;
    else if (tokens[i]!.text === close && --depth === 0) return i;
  }
  return -1;
}

function qualifiedName(tokens: Token[]): string {
  return tokens
    .filter((token) => isIdentifier(token) || token.text === ".")
    .map((token) => token.text)
    .join("");
}

function resolutionContext(tokens: Token[]): ResolutionContext {
  let namespace = "";
  const usings: string[] = [];
  const aliases = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    if (isKeyword(tokens[i], "namespace")) {
      const end = tokens.findIndex((token, index) => index > i && token.text === ";");
      if (end > i) namespace = qualifiedName(tokens.slice(i + 1, end));
      i = end > i ? end : i;
      continue;
    }
    if (isKeyword(tokens[i], "using")) {
      const end = tokens.findIndex((token, index) => index > i && token.text === ";");
      if (end < 0) break;
      const declaration = tokens.slice(i + 1, end);
      const equals = declaration.findIndex((token) => token.text === "=");
      if (equals > 0 && isIdentifier(declaration[0])) {
        const target = qualifiedName(declaration.slice(equals + 1));
        if (target !== "") aliases.set(declaration[0]!.lower, target);
      } else {
        const target = qualifiedName(declaration);
        if (target !== "") usings.push(target);
      }
      i = end;
      continue;
    }
    if (tokens[i]?.kind === "word" && OBJECT_KEYWORDS.has(tokens[i]!.lower) &&
        (/^\d+$/.test(tokens[i + 1]?.text ?? "") || (tokens[i]!.lower === "interface" && isIdentifier(tokens[i + 1])))) break;
  }
  return { namespace, usings, aliases };
}

function objectSpans(tokens: Token[]): ObjectSpan[] {
  const spans: ObjectSpan[] = [];
  for (let i = 0; i < tokens.length - 3; i++) {
    const typeName = tokens[i]!.lower;
    if (tokens[i]!.kind !== "word" || !OBJECT_KEYWORDS.has(typeName)) continue;
    const isInterface = typeName === "interface";
    if (isInterface ? !isIdentifier(tokens[i + 1]) : !/^\d+$/.test(tokens[i + 1]!.text)) continue;
    const objectType = isInterface ? -1 : AL_OBJECT_TYPE[typeName];
    if (objectType === undefined) continue;
    const nameIndex = isInterface ? i + 1 : i + 2;
    let open = nameIndex + 1;
    while (open < tokens.length && tokens[open]!.text !== "{") open++;
    if (open >= tokens.length) continue;
    const close = matching(tokens, open, "{", "}");
    if (close < 0) continue;
    spans.push({
      objectType,
      typeName,
      objectId: isInterface ? 0 : Number(tokens[i + 1]!.text),
      name: tokens[nameIndex]!.text,
      start: i,
      open,
      close,
    });
    i = close;
  }
  return spans;
}

function declarationStart(tokens: Token[], procedureIndex: number): { index: number; attributes: Set<string> } {
  let start = procedureIndex;
  if (start > 0 && tokens[start - 1]!.kind === "word" && ACCESS.has(tokens[start - 1]!.lower)) start--;
  const attributes = new Set<string>();
  let cursor = start - 1;
  while (cursor >= 0 && tokens[cursor]!.text === "]") {
    let depth = 1;
    let open = cursor - 1;
    for (; open >= 0; open--) {
      if (tokens[open]!.text === "]") depth++;
      if (tokens[open]!.text === "[" && --depth === 0) break;
    }
    if (open < 0) break;
    for (let i = open + 1; i < cursor; i++) {
      if (tokens[i]!.kind === "word") attributes.add(tokens[i]!.lower);
    }
    start = open;
    cursor = open - 1;
  }
  return { index: start, attributes };
}

function splitTopLevel(tokens: Token[], separator: string): Token[][] {
  const groups: Token[][] = [];
  let current: Token[] = [];
  let square = 0;
  let round = 0;
  for (const token of tokens) {
    if (token.text === "[") square++;
    else if (token.text === "]") square--;
    else if (token.text === "(") round++;
    else if (token.text === ")") round--;
    if (token.text === separator && square === 0 && round === 0) {
      groups.push(current);
      current = [];
    } else current.push(token);
  }
  groups.push(current);
  return groups;
}

function typeName(tokens: Token[]): string {
  return tokens
    .filter((token) => token.text !== ";" && !isKeyword(token, "temporary"))
    .map((token) => token.text)
    .join("")
    .trim();
}

function parseType(tokensInput: Token[], catalog: SubtypeCatalog, context: ResolutionContext): AlTypeRef {
  const tokens = tokensInput.filter((token) => token.text !== ";" && !isKeyword(token, "temporary"));
  if (tokens.length === 0) return { navTypeKind: NAV_TYPE.none!, symbolKind: SYMBOL_KIND.named! };
  const first = tokens[0]!.kind === "word" ? tokens[0]!.lower : "";
  if (first === "array") {
    return {
      navTypeKind: NAV_TYPE.array!,
      symbolKind: SYMBOL_KIND.named!,
      unresolved: "array parameter method identities are not resolved conservatively",
    };
  }
  if (first === "list" || first === "dictionary") {
    const open = tokens.findIndex((token) => token.text === "[");
    const close = open < 0 ? -1 : matching(tokens, open, "[", "]");
    if (open < 0 || close < 0) {
      return { navTypeKind: NAV_TYPE[first]!, symbolKind: SYMBOL_KIND.named!, unresolved: `unsupported ${first} type syntax` };
    }
    const args = splitTopLevel(tokens.slice(open + 1, close), ",").map((part) => parseType(part, catalog, context));
    const expected = first === "list" ? 1 : 2;
    return {
      navTypeKind: NAV_TYPE[first]!,
      symbolKind: SYMBOL_KIND.named!,
      typeArguments: args,
      unresolved: args.length === expected ? undefined : `${first} requires ${expected} type argument(s)`,
    };
  }
  if (first === "record" || first === "codeunit" || first === "page" || first === "report" || first === "xmlport" ||
      first === "query" || first === "enum" || first === "interface" || first === "testpage" || first === "testrequestpage" ||
      first === "dotnet") {
    const rawSubtype = typeName(tokens.slice(1));
    const identity = first === "dotnet" ? null : catalog.resolve(first, rawSubtype, context);
    const numericId = /^\d+$/.test(rawSubtype) ? Number(rawSubtype) : undefined;
    const subtypeId = numericId ?? identity?.id;
    const identityResolved = first === "interface" ? identity !== null : subtypeId !== undefined;
    return {
      navTypeKind: NAV_TYPE[first]!,
      symbolKind: SYMBOL_KIND[first]!,
      subtypeKind: first,
      subtypeName: identity?.name ?? rawSubtype,
      subtypeId,
      unresolved: first === "dotnet"
        ? (rawSubtype === "" ? "missing DotNet subtype" : undefined)
        : (!identityResolved ? `unable to resolve ${first} subtype '${rawSubtype}'` : undefined),
    };
  }
  const navTypeKind = NAV_TYPE[first];
  if (navTypeKind === undefined) {
    return { navTypeKind: null, symbolKind: SYMBOL_KIND.named!, unresolved: `unsupported AL type '${typeName(tokens)}'` };
  }
  const open = tokens.findIndex((token) => token.text === "[");
  const length = open >= 0 && /^\d+$/.test(tokens[open + 1]?.text ?? "") ? Number(tokens[open + 1]!.text) : undefined;
  return { navTypeKind, symbolKind: SYMBOL_KIND.named!, length };
}

function parseParameters(
  tokens: Token[],
  catalog: SubtypeCatalog,
  context: ResolutionContext,
): { parameters: ParsedParameter[]; warnings: string[] } {
  const parameters: ParsedParameter[] = [];
  const warnings: string[] = [];
  for (const group of splitTopLevel(tokens, ";")) {
    let square = 0;
    const colon = group.findIndex((token) => {
      if (token.text === "[") square++;
      else if (token.text === "]") square--;
      return token.text === ":" && square === 0;
    });
    if (colon < 0) continue;
    const names = group.slice(0, colon).filter((token) => token.text === "," || isIdentifier(token));
    const isVar = isKeyword(names[0], "var");
    const declared = names.filter((token) => token.text !== "," && !isKeyword(token, "var"));
    // Each AL parameter carries its own type (alc rejects `First, Second: Integer` with AL0104),
    // so a comma-grouped name list means this source is not what the server compiled.
    if (declared.length !== 1) {
      warnings.push(
        `line ${group[0]?.line ?? 0}: unable to parse parameter declaration '${group.map((token) => token.text).join(" ")}'`,
      );
      continue;
    }
    parameters.push({ isVar, type: parseType(group.slice(colon + 1), catalog, context) });
  }
  return { parameters, warnings };
}

function procedureEnd(tokens: Token[], begin: number, limit: number): number {
  let depth = 0;
  for (let i = begin; i < limit; i++) {
    const keyword = tokens[i]!.kind === "word" ? tokens[i]!.lower : "";
    if (keyword === "begin" || keyword === "case" || keyword === "repeat") depth++;
    else if (keyword === "end" || keyword === "until") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseProcedures(
  source: string,
  catalog: SubtypeCatalog,
  context: ResolutionContext,
  semanticDirectiveLines: number[] = [],
): {
  procedures: ParsedProcedure[];
  unsupportedExecutables: ParsedUnsupportedExecutable[];
  unattributedCode: ParsedUnattributedCode[];
  complete: boolean;
  warnings: string[];
} {
  const tokens = tokenize(source);
  const procedures: ParsedProcedure[] = [];
  const unsupportedExecutables: ParsedUnsupportedExecutable[] = [];
  const warnings: string[] = [];
  const objects = objectSpans(tokens);
  for (const object of objects) {
    for (let i = object.open + 1; i < object.close; i++) {
      if (isKeyword(tokens[i], "trigger")) {
        const name = tokens[i + 1]?.text;
        if (!name || !isIdentifier(tokens[i + 1])) {
          warnings.push(`line ${tokens[i]!.line}: unable to parse trigger name`);
          continue;
        }
        let openParen = i + 2;
        while (openParen < object.close && tokens[openParen]!.text !== "(") {
          if (isKeyword(tokens[openParen], "procedure") || isKeyword(tokens[openParen], "trigger")) break;
          openParen++;
        }
        if (openParen >= object.close || tokens[openParen]!.text !== "(") {
          warnings.push(`line ${tokens[i]!.line}: unable to parse trigger '${name}' parameter list`);
          continue;
        }
        const closeParen = matching(tokens, openParen, "(", ")", object.close);
        if (closeParen < 0) {
          warnings.push(`line ${tokens[i]!.line}: unable to parse trigger '${name}' parameter list`);
          continue;
        }
        let begin = closeParen + 1;
        while (begin < object.close && !isKeyword(tokens[begin], "begin")) {
          if (isKeyword(tokens[begin], "procedure") || isKeyword(tokens[begin], "trigger")) break;
          begin++;
        }
        if (begin >= object.close || !isKeyword(tokens[begin], "begin")) {
          warnings.push(`line ${tokens[i]!.line}: unable to find executable body for trigger '${name}'`);
          continue;
        }
        const end = procedureEnd(tokens, begin, object.close);
        if (end < 0) {
          warnings.push(`line ${tokens[i]!.line}: unable to find the end of trigger '${name}'`);
          continue;
        }
        const declaration = declarationStart(tokens, i);
        unsupportedExecutables.push({
          object,
          kind: "trigger",
          name,
          startLine: tokens[declaration.index]!.line,
          endLine: tokens[end]!.line,
          warning: "Trigger method identities are not classified by local discovery.",
        });
        i = end;
        continue;
      }
      if (!isKeyword(tokens[i], "procedure")) continue;
      if (object.typeName === "interface") continue;
      const name = tokens[i + 1]?.text;
      if (!name || !isIdentifier(tokens[i + 1])) {
        warnings.push(`line ${tokens[i]!.line}: unable to parse procedure name`);
        continue;
      }
      let openParen = i + 2;
      while (openParen < object.close && tokens[openParen]!.text !== "(") {
        if (isKeyword(tokens[openParen], "procedure") || isKeyword(tokens[openParen], "trigger")) break;
        openParen++;
      }
      if (openParen >= object.close || tokens[openParen]!.text !== "(") {
        warnings.push(`line ${tokens[i]!.line}: unable to parse procedure '${name}' parameter list`);
        continue;
      }
      const closeParen = matching(tokens, openParen, "(", ")", object.close);
      if (closeParen < 0) {
        warnings.push(`line ${tokens[i]!.line}: unable to parse procedure '${name}' parameter list`);
        continue;
      }
      let begin = closeParen + 1;
      while (begin < object.close && !isKeyword(tokens[begin], "begin")) {
        if (isKeyword(tokens[begin], "procedure") || isKeyword(tokens[begin], "trigger")) break;
        begin++;
      }
      if (begin >= object.close || !isKeyword(tokens[begin], "begin")) {
        warnings.push(`line ${tokens[i]!.line}: unable to find executable body for procedure '${name}'`);
        continue;
      }
      const end = procedureEnd(tokens, begin, object.close);
      if (end < 0) {
        warnings.push(`line ${tokens[i]!.line}: unable to find the end of procedure '${name}'`);
        continue;
      }
      const declaration = declarationStart(tokens, i);
      const signatureTail = tokens.slice(closeParen + 1, begin);
      const variables = signatureTail.findIndex((token) => isKeyword(token, "var"));
      const headerTail = variables < 0 ? signatureTail : signatureTail.slice(0, variables);
      const colon = headerTail.findIndex((token) => token.text === ":");
      const returnTokens = colon < 0
        ? []
        : headerTail.slice(colon + 1, headerTail.findIndex((token, index) => index > colon && token.text === ";") >= 0
          ? headerTail.findIndex((token, index) => index > colon && token.text === ";")
          : headerTail.length);
      const eventLike = [...declaration.attributes].some((attribute) =>
        attribute === "integrationevent" || attribute === "businessevent" || attribute === "internalevent" ||
        attribute === "eventsubscriber" || attribute.endsWith("handler"));
      // WIRE: alc 18/runtime 17 emits a [TryFunction] MethodId using an implicit Boolean
      // return even though the AL declaration has no return type (compiler fixture: TryDivide).
      const returnType = declaration.attributes.has("tryfunction")
        ? { navTypeKind: NAV_TYPE.boolean!, symbolKind: SYMBOL_KIND.named! }
        : parseType(returnTokens, catalog, context);
      const parsedParameters = parseParameters(tokens.slice(openParen + 1, closeParen), catalog, context);
      warnings.push(...parsedParameters.warnings);
      procedures.push({
        object,
        name,
        startLine: tokens[declaration.index]!.line,
        endLine: tokens[end]!.line,
        parameters: parsedParameters.parameters,
        unresolvedParameters: parsedParameters.warnings.length > 0,
        returnType,
        eventLike,
      });
      i = end;
    }
  }
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!isKeyword(token, "procedure") && !isKeyword(token, "trigger")) continue;
    if (!objects.some((object) => index > object.open && index < object.close)) {
      warnings.push(`line ${token.line}: ${token.lower} declaration was outside a recognized AL object`);
    }
  }
  // Only lines carrying a name, keyword, or literal can change behaviour on their own; a line
  // holding nothing but punctuation (a brace, a continuation parenthesis) cannot.
  const semantic = (token: Token): boolean => token.kind !== "symbol";
  const unattributedCode: ParsedUnattributedCode[] = [];
  const memberSpans = [...procedures, ...unsupportedExecutables]
    .map((member) => ({ start: member.startLine, end: member.endLine }));
  for (const object of objects) {
    const members = [...procedures, ...unsupportedExecutables]
      .filter((member) => member.object === object)
      .map((member) => ({ start: member.startLine, end: member.endLine }));
    const lines = new Set<number>();
    for (let index = object.start; index <= object.close; index++) {
      const line = tokens[index]!.line;
      if (!semantic(tokens[index]!)) continue;
      if (members.some((member) => line >= member.start && line <= member.end)) continue;
      lines.add(line);
    }
    if (lines.size > 0) unattributedCode.push({ object, lines: [...lines].sort((a, b) => a - b) });
  }
  const fileLevel = new Set<number>();
  for (let index = 0; index < tokens.length; index++) {
    if (objects.some((object) => index >= object.start && index <= object.close)) continue;
    if (!semantic(tokens[index]!)) continue;
    fileLevel.add(tokens[index]!.line);
  }
  if (fileLevel.size > 0) unattributedCode.push({ object: null, lines: [...fileLevel].sort((a, b) => a - b) });
  for (const line of semanticDirectiveLines) {
    if (memberSpans.some((member) => line >= member.start && line <= member.end)) continue;
    const object = objects.find((candidate) =>
      line >= tokens[candidate.start]!.line && line <= tokens[candidate.close]!.line) ?? null;
    const existing = unattributedCode.find((entry) => entry.object === object);
    if (existing) {
      if (!existing.lines.includes(line)) existing.lines.push(line);
      existing.lines.sort((a, b) => a - b);
    } else {
      unattributedCode.push({ object, lines: [line] });
    }
  }
  unattributedCode.sort((left, right) => (left.lines[0] ?? 0) - (right.lines[0] ?? 0));
  return { procedures, unsupportedExecutables, unattributedCode, complete: warnings.length === 0, warnings };
}

function fnvUtf16(value: string): number {
  let hash = -2128831035;
  const bytes = Buffer.from(value, "utf16le");
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return hash | 0;
}

function combine(hash: number, ...values: number[]): number {
  for (const value of values) hash = ((((hash << 5) + hash + (hash >> 27)) ^ value) | 0);
  return hash;
}

function typeKey(type: AlTypeRef): string | null {
  return Object.entries(NAV_TYPE).find(([, value]) => value === type.navTypeKind)?.[0] ?? null;
}

function parameterKind(type: AlTypeRef): number | null {
  if (type.navTypeKind === null) return null;
  const key = typeKey(type);
  return key !== null && RETURN_VALUE_TYPES.has(key) ? (type.navTypeKind & ~RETURN_VALUE_MASK) : type.navTypeKind;
}

function subtypeHash(type: AlTypeRef, runtimeMajor: number, recursive = false): number | null {
  if (type.unresolved || type.navTypeKind === null) return null;
  const key = typeKey(type);
  if (key === null) return null;
  if (["table", "testrequestpage", "testpage", "record", "codeunit", "page", "xmlport", "query", "enum"].includes(key)) {
    return type.subtypeId ?? null;
  }
  if (key === "interface" || key === "dotnet") return type.subtypeName ? fnvUtf16(type.subtypeName) : null;
  if (key === "list" || key === "dictionary") {
    const args = type.typeArguments ?? [];
    if (args.some((arg) => arg.unresolved || arg.navTypeKind === null)) return null;
    let hash: number;
    if (runtimeMajor >= 11) {
      hash = combine(type.navTypeKind, args.length);
      for (const arg of args) {
        hash = combine(hash, arg.symbolKind);
        if (typeKey(arg) === "enum") {
          if (arg.subtypeId === undefined) return null;
          hash = combine(hash, arg.subtypeId);
        }
      }
      const first = subtypeHash(args[0]!, runtimeMajor, true);
      if (first === null) return null;
      hash = combine(hash, first);
    } else {
      const first = subtypeHash(args[0]!, runtimeMajor, true);
      if (first === null) return null;
      hash = first;
    }
    for (let i = 1; i < args.length; i++) {
      const next = subtypeHash(args[i]!, runtimeMajor, true);
      if (next === null) return null;
      hash = combine(hash, next);
    }
    return hash;
  }
  if (recursive) {
    let hash = type.navTypeKind;
    if (type.length !== undefined) hash = combine(hash, type.length);
    return hash;
  }
  return 1;
}

// WIRE: procedure coverage reports compiler-generated MethodId values. The calculation is
// black-box validated against alc 18/runtime 17 compiler output and a BC28 TestRunCompleted
// payload; compiler-grounded vectors and provenance live under tests/fixtures/coverage-gap/.
export function calculateProcedureMethodId(
  name: string,
  returnType: AlTypeRef,
  parameters: ParsedParameter[],
  runtimeMajor: number,
  eventLike = false,
  containingObject?: { objectType: number; objectId: number },
): { methodId: number | null; warning?: string } {
  if (returnType.navTypeKind === null || returnType.unresolved) {
    return { methodId: null, warning: returnType.unresolved ?? "unresolved return type" };
  }
  // WIRE: alc uses .NET's simple, length-preserving invariant char mapping for method names.
  // JavaScript's full mapping expands legal quoted identifiers such as ß and produces a wrong ID.
  let hash = combine(fnvUtf16(upperInvariantUtf16(name)), returnType.navTypeKind);
  const requiresSubtype = !eventLike && parameters.some((parameter) => {
    const key = typeKey(parameter.type);
    return key !== null && SUBTYPE_KIND.has(key);
  });
  if (runtimeMajor < 7 && requiresSubtype) {
    return { methodId: null, warning: "legacy runtime subtype method IDs are not resolved conservatively" };
  }
  for (let index = 0; index < parameters.length; index++) {
    const parameter = parameters[index]!;
    if (parameter.type.unresolved && !eventLike) {
      return { methodId: null, warning: parameter.type.unresolved };
    }
    const kind = parameterKind(parameter.type);
    if (kind === null) return { methodId: null, warning: parameter.type.unresolved ?? "unresolved parameter type" };
    hash = combine(hash, index, parameter.isVar ? 1 : 0, kind);
    if (requiresSubtype) {
      const subtype = subtypeHash(parameter.type, runtimeMajor);
      if (subtype === null) return { methodId: null, warning: parameter.type.unresolved ?? "unresolved parameter subtype" };
      hash = combine(hash, subtype);
    }
  }
  // WIRE: MethodSymbol.AdjustIdForSystemCodeunits maps method hashes for codeunits in the
  // reserved >= 2,000,000,000 range to a positive value below 1,250,000,000.
  if (containingObject !== undefined && containingObject.objectType === AL_OBJECT_TYPE.codeunit && containingObject.objectId >= 2_000_000_000) {
    hash = Math.abs(hash) % 1_250_000_000;
  }
  return { methodId: hash };
}

async function walkAlFiles(dir: string, found: string[] = []): Promise<string[]> {
  // Sorted: Linux lists a directory in no fixed order, and results keep this order.
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walkAlFiles(join(dir, entry.name), found);
    } else if (entry.name.toLowerCase().endsWith(".al")) found.push(resolve(dir, entry.name));
  }
  return found;
}

function addLocalDeclarations(catalog: SubtypeCatalog, source: string, context: ResolutionContext): void {
  const tokens = tokenize(source);
  for (let i = 0; i < tokens.length - 2; i++) {
    const kind = tokens[i]!.lower;
    if (tokens[i]!.kind !== "word" || !OBJECT_KEYWORDS.has(kind)) continue;
    if (kind === "interface" && isIdentifier(tokens[i + 1])) {
      catalog.add("interface", tokens[i + 1]!.text, 0, true, context.namespace);
      continue;
    }
    if (!/^\d+$/.test(tokens[i + 1]!.text)) continue;
    const id = Number(tokens[i + 1]!.text);
    const name = tokens[i + 2]!.text;
    if (!isIdentifier(tokens[i + 2])) continue;
    if (kind === "table") catalog.add("record", name, id, true, context.namespace);
    else if (kind === "page") {
      catalog.add("page", name, id, true, context.namespace);
      catalog.add("testpage", name, id, true, context.namespace);
    } else if (kind === "report") {
      catalog.add("report", name, id, true, context.namespace);
      catalog.add("testrequestpage", name, id, true, context.namespace);
    } else if (["codeunit", "xmlport", "query", "enum"].includes(kind)) {
      catalog.add(kind, name, id, true, context.namespace);
    }
  }
}

function addDefinitions(catalog: SubtypeCatalog, value: unknown, key: string, kinds: string[], containerNamespace: string): void {
  const definitions = (value as Record<string, unknown>)[key];
  if (!Array.isArray(definitions)) return;
  for (const definition of definitions) {
    if (typeof definition !== "object" || definition === null) continue;
    const record = definition as Record<string, unknown>;
    if (typeof record["Id"] !== "number" || typeof record["Name"] !== "string") continue;
    const namespace = typeof record["Namespace"] === "string" ? record["Namespace"] : containerNamespace;
    for (const kind of kinds) catalog.add(kind, record["Name"], record["Id"], false, namespace);
  }
}

function addContainerDefinitions(catalog: SubtypeCatalog, value: unknown, containerNamespace = ""): void {
  if (typeof value !== "object" || value === null) return;
  addDefinitions(catalog, value, "Tables", ["record"], containerNamespace);
  addDefinitions(catalog, value, "Codeunits", ["codeunit"], containerNamespace);
  addDefinitions(catalog, value, "Pages", ["page", "testpage"], containerNamespace);
  addDefinitions(catalog, value, "Reports", ["report", "testrequestpage"], containerNamespace);
  addDefinitions(catalog, value, "XmlPorts", ["xmlport"], containerNamespace);
  addDefinitions(catalog, value, "Queries", ["query"], containerNamespace);
  addDefinitions(catalog, value, "EnumTypes", ["enum"], containerNamespace);
  addDefinitions(catalog, value, "Interfaces", ["interface"], containerNamespace);
  const namespaces = (value as Record<string, unknown>)["Namespaces"];
  if (!Array.isArray(namespaces)) return;
  for (const child of namespaces) {
    if (typeof child !== "object" || child === null || typeof (child as Record<string, unknown>)["Name"] !== "string") continue;
    const name = (child as Record<string, unknown>)["Name"] as string;
    const nestedNamespace = containerNamespace === "" ? name : `${containerNamespace}.${name}`;
    addContainerDefinitions(catalog, child, nestedNamespace);
  }
}

function addReferencedSubtypes(catalog: SubtypeCatalog, root: unknown): void {
  const stack: unknown[] = [root];
  const kindByTypeName: Record<string, string> = {
    Record: "record",
    Codeunit: "codeunit",
    Page: "page",
    Report: "report",
    XmlPort: "xmlport",
    Query: "query",
    Enum: "enum",
    Interface: "interface",
    TestPage: "testpage",
    TestRequestPage: "testrequestpage",
  };
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) { stack.push(...value); continue; }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    const kind = typeof record["Name"] === "string" ? kindByTypeName[record["Name"]] : undefined;
    const subtype = record["Subtype"];
    if (kind && typeof subtype === "object" && subtype !== null) {
      const typed = subtype as Record<string, unknown>;
      if (typeof typed["Name"] === "string" && typeof typed["Id"] === "number") {
        const namespace = typeof typed["Namespace"] === "string" ? typed["Namespace"] : "";
        catalog.add(kind, typed["Name"], typed["Id"], false, namespace);
      }
    }
    stack.push(...Object.values(record));
  }
}

async function addDependencySymbols(
  catalog: SubtypeCatalog,
  project: string,
  cache?: AlProcedureDiscoveryCache,
): Promise<string[]> {
  // WIRE: AL compiler .app packages expose object identities in SymbolReference.json under
  // module-level and recursively nested Namespaces[] containers, each with Tables/Codeunits/
  // Pages/Reports/XmlPorts/Queries/EnumTypes/Interfaces. Parameter type nodes also carry
  // Name + Subtype{Name,Id}; verified against AL Development Tools 17.0.34.45391 output.
  const warnings: string[] = [];
  let packages: string[];
  try {
    packages = (await readdir(join(project, ".alpackages"), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".app"))
      .map((entry) => join(project, ".alpackages", entry.name));
  } catch {
    return warnings;
  }
  for (const file of packages) {
    try {
      const metadata = await stat(file);
      const cached = cache?.packages.get(file);
      if (cached && cached.mtimeMs === metadata.mtimeMs && cached.size === metadata.size) {
        for (const symbol of cached.symbols) catalog.add(symbol.kind, symbol.name, symbol.id, false, symbol.namespace);
        continue;
      }
      const zip = await readFile(file);
      const symbols = readSymbolReference(zip);
      if (!symbols) continue;
      const packageCatalog = new SubtypeCatalog();
      addContainerDefinitions(packageCatalog, symbols);
      // Symbol packages can omit a moved object's top-level definition while still carrying its
      // exact subtype identity on method parameters. Those references are authoritative too.
      addReferencedSubtypes(packageCatalog, symbols);
      const packageSymbols = packageCatalog.dependencySymbols();
      for (const symbol of packageSymbols) catalog.add(symbol.kind, symbol.name, symbol.id, false, symbol.namespace);
      cache?.packages.set(file, { mtimeMs: metadata.mtimeMs, size: metadata.size, symbols: packageSymbols });
    } catch {
      warnings.push(`Unable to read dependency symbols from ${file}`);
    }
  }
  return warnings;
}

async function projectSettings(project: string): Promise<{ runtimeMajor: number; preprocessorSymbols: Set<string> }> {
  let text: string;
  try {
    text = await readFile(join(project, "app.json"), "utf8");
  } catch (error) {
    // The runtime selects hash variants, so guessing it for a directory that is not an AL app
    // yields confidently wrong method IDs. Refuse instead.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new BcDevError(
        "CONFIGURATION_ERROR",
        "The AL project has no app.json, so coverage gap analysis cannot pin the runtime that determines method identities",
        "configuration",
        false,
        { project },
      );
    }
    throw new BcDevError(
      "CONFIGURATION_ERROR",
      "Unable to read app.json for coverage gap analysis",
      "configuration",
      false,
      { project },
      { cause: error },
    );
  }
  let app: { runtime?: unknown; preprocessorSymbols?: unknown };
  try {
    app = JSON.parse(text) as typeof app;
  } catch (error) {
    throw new BcDevError(
      "CONFIGURATION_ERROR",
      "Unable to parse app.json for coverage gap analysis",
      "configuration",
      false,
      { project },
      { cause: error },
    );
  }
  if (typeof app.runtime !== "string" || !/^\d+(?:\.\d+)*$/.test(app.runtime)) {
    throw new BcDevError(
      "CONFIGURATION_ERROR",
      "app.json must declare a numeric runtime string for coverage gap analysis",
      "configuration",
    );
  }
  if (app.preprocessorSymbols !== undefined &&
      (!Array.isArray(app.preprocessorSymbols) || app.preprocessorSymbols.some((symbol) => typeof symbol !== "string"))) {
    throw new BcDevError("CONFIGURATION_ERROR", "app.json preprocessorSymbols must be an array of strings", "configuration");
  }
  return {
    runtimeMajor: Number(app.runtime.split(".")[0]),
    preprocessorSymbols: new Set((app.preprocessorSymbols as string[] | undefined)?.map((symbol) => symbol.toUpperCase()) ?? []),
  };
}

export async function discoverAlProcedureIdentities(
  projectDir: string,
  relativeFiles: string[],
  cache?: AlProcedureDiscoveryCache,
): Promise<AlProcedureDiscoveryResult> {
  const project = resolve(projectDir);
  const catalog = new SubtypeCatalog();
  const settings = await projectSettings(project);
  let allSources: PreparedSource[];
  try {
    const allFiles = await walkAlFiles(project);
    allSources = await Promise.all(allFiles.map(async (file) => {
      const original = await readFile(file, "utf8");
      const preprocessed = preprocessSource(original, settings.preprocessorSymbols);
      return {
        file,
        source: preprocessed.source,
        context: resolutionContext(tokenize(preprocessed.source)),
        semanticDirectiveLines: preprocessed.semanticDirectiveLines,
        complete: preprocessed.complete,
        warnings: preprocessed.warnings,
      };
    }));
  } catch (error) {
    if (error instanceof BcDevError) throw error;
    throw new BcDevError(
      "CONFIGURATION_ERROR",
      "Unable to read the AL project source for coverage gap analysis",
      "configuration",
      false,
      { project },
      { cause: error },
    );
  }
  for (const entry of allSources) addLocalDeclarations(catalog, entry.source, entry.context);
  const warnings = await addDependencySymbols(catalog, project, cache);
  const wanted = new Set(relativeFiles.map((file) => resolve(project, file)));
  const procedures: AlProcedureIdentity[] = [];
  const unsupportedExecutables: AlUnsupportedExecutable[] = [];
  const unattributedCode: AlUnattributedCode[] = [];
  let complete = true;
  const foundWanted = new Set<string>();
  for (const {
    file,
    source,
    context,
    semanticDirectiveLines,
    complete: preprocessingComplete,
    warnings: preprocessingWarnings,
  } of allSources) {
    if (!wanted.has(file)) continue;
    foundWanted.add(file);
    const relativeFile = relative(project, file).split("\\").join("/");
    if (!preprocessingComplete) complete = false;
    warnings.push(...preprocessingWarnings.map((warning) => `${relativeFile}:${warning}`));
    const parsedFile = parseProcedures(source, catalog, context, semanticDirectiveLines);
    if (!parsedFile.complete) complete = false;
    warnings.push(...parsedFile.warnings.map((warning) => `${relativeFile}:${warning}`));
    for (const executable of parsedFile.unsupportedExecutables) {
      unsupportedExecutables.push({
        objectType: executable.object.objectType,
        objectId: executable.object.objectId,
        objectName: executable.object.name,
        kind: executable.kind,
        name: executable.name,
        file,
        relativeFile,
        startLine: executable.startLine,
        endLine: executable.endLine,
        warning: executable.warning,
      });
    }
    for (const parsed of parsedFile.unattributedCode) {
      unattributedCode.push({
        objectType: parsed.object?.objectType ?? null,
        objectId: parsed.object?.objectId ?? null,
        objectName: parsed.object?.name ?? null,
        file,
        relativeFile,
        lines: parsed.lines,
      });
    }
    for (const parsed of parsedFile.procedures) {
      const identity = parsed.unresolvedParameters
        ? { methodId: null, warning: "unable to parse the parameter list" }
        : calculateProcedureMethodId(
          parsed.name,
          parsed.returnType,
          parsed.parameters,
          settings.runtimeMajor,
          parsed.eventLike,
          { objectType: parsed.object.objectType, objectId: parsed.object.objectId },
        );
      procedures.push({
        objectType: parsed.object.objectType,
        objectId: parsed.object.objectId,
        objectName: parsed.object.name,
        name: parsed.name,
        file,
        relativeFile,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
        methodId: identity.methodId,
        identityWarning: identity.warning,
        signature: { returnType: parsed.returnType, parameters: parsed.parameters, eventLike: parsed.eventLike },
      });
    }
  }
  for (const missing of [...wanted].filter((file) => !foundWanted.has(file))) {
    complete = false;
    warnings.push(`${relative(project, missing).split("\\").join("/")}: changed AL file was not readable during procedure discovery`);
  }
  return {
    procedures,
    unsupportedExecutables,
    unattributedCode,
    warnings: [...new Set(warnings)],
    complete,
  };
}

export interface TestMethodIdentity {
  codeunitId: number;
  codeunitName: string;
  method: string;
  file: string;
  /** Where discovery found the method (the call-graph join by location); absent when it did not. */
  relativeFile?: string;
  startLine?: number;
  endLine?: number;
  /** Matches coverage[].testMethodId; null when the identity could not be resolved. */
  methodId: number | null;
  warning?: string;
}

/**
 * Maps every [Test] method of the project's test codeunits to the method ID BC reports as
 * `testMethodId` in procedure coverage, so coverage entries can be joined back to method names.
 */
export async function discoverTestMethodIdentities(
  projectDir: string,
  cache?: AlProcedureDiscoveryCache,
): Promise<{ methods: TestMethodIdentity[]; warnings: string[]; complete: boolean }> {
  const project = resolve(projectDir);
  const codeunits = await discoverTests(project);
  const found = await discoverAlProcedureIdentities(
    project,
    codeunits.map((codeunit) => relative(project, codeunit.file)),
    cache,
  );
  let complete = found.complete;
  const methods: TestMethodIdentity[] = [];
  for (const codeunit of codeunits) {
    for (const method of codeunit.methods) {
      // AL identifiers are case-insensitive.
      const procedure = found.procedures.find((candidate) =>
        candidate.objectType === AL_OBJECT_TYPE.codeunit &&
        candidate.objectId === codeunit.codeunitId &&
        candidate.name.toLowerCase() === method.toLowerCase());
      const identity: TestMethodIdentity = {
        codeunitId: codeunit.codeunitId,
        codeunitName: codeunit.name,
        method,
        file: codeunit.file,
        ...(procedure ? { relativeFile: procedure.relativeFile, startLine: procedure.startLine, endLine: procedure.endLine } : {}),
        methodId: procedure?.methodId ?? null,
      };
      const warning = procedure ? procedure.identityWarning : "test method was not found by procedure discovery";
      if (warning) identity.warning = warning;
      if (identity.methodId === null) complete = false;
      methods.push(identity);
    }
  }
  return { methods, warnings: found.warnings, complete };
}
