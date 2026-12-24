import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALSEM_ENV_VAR } from "../../src/core/call-graph";
import { createAlSemRiskProvider, findRisk, parseAlSemDigest, sortByRisk, type RiskSubject, type RoutineRisk } from "../../src/core/risk";
import { dependencyWorkspace } from "../fixtures/alsem-deps-packages";
import { pinnedAlsem } from "../fixtures/pinned-alsem";

const fixture = join(import.meta.dir, "..", "fixtures", "alsem-risk");
const recorded = readFileSync(join(fixture, "digest.json"), "utf8");
const subject = (name: string, startLine: number, objectType = 5): RiskSubject =>
  ({ objectType, objectId: 50990, name, relativeFile: "src/RiskOps.Codeunit.al", startLine });

describe("alsem digest risk", () => {
  const entries = parseAlSemDigest(recorded);

  test("summarizes effects per routine from the recorded digest", () => {
    const risk = (name: string, line: number) => findRisk(entries, subject(name, line))!;
    expect(risk("PostOrder", 3)).toMatchObject({ level: "commits", commits: true, writes: ["Risk Order"], summary: "commits; writes Risk Order" });
    expect(risk("ResetAmount", 13)).toMatchObject({ level: "writes", summary: "writes Risk Order" });
    expect(risk("CheckAmount", 22)).toMatchObject({ level: "error-ui", errors: true });
    expect(risk("Double", 28)).toMatchObject({ level: "none", writes: [] });
  });

  test("a temp-only write and one the literal arguments rule out are not writes", () => {
    const write = (tempState: string, status = "live") => ({ effect: "e:1", status, detail: { tempState } });
    const entry = (hash: string, display: string, effects: unknown[]) =>
      ({ routine: { stableId: `a:Codeunit:50990#${hash}`, display, anchor: { file: "ws:src/RiskOps.Codeunit.al", line: 1 } }, effects });
    const doc = { kind: "digest", schemaVersion: "5.0.0", payload: {
      effects: { "e:1": { type: "DB_INSERT", detail: { resourceId: "a/table/1", resourceDisplay: "Risk Order" } } },
      entries: [
        entry("x", "Fill", [write("temporary")]),
        entry("y", "Mixed", [write("temporary"), write("not resolved")]),
        entry("z", "Dead", [write("not temporary", "literal-dead")]),
      ],
    } };
    expect(parseAlSemDigest(JSON.stringify(doc)).map((e) => [e.display, e.risk.level, e.risk.writes])).toEqual([
      ["Fill", "none", []], ["Mixed", "writes", ["Risk Order"]], ["Dead", "none", []],
    ]);
  });

  // Writes behind one dependency call are one digest row that lists its tables in `resources`.
  const dependencyWrites = { level: "commits", commits: true, writes: ["Dep Item", "Dep Second"] };
  test("names the tables written through a dependency call", () => {
    const [entry] = parseAlSemDigest(readFileSync(join(fixture, "../alsem-dep-writes/digest.json"), "utf8"));
    expect({ ...entry!.risk, writes: entry!.risk.writes.sort() }).toMatchObject(dependencyWrites);
  });

  test("the object type takes part in the join (table 50990 is not codeunit 50990)", () => {
    expect(findRisk(entries, subject("PostOrder", 3, 1))).toBeUndefined();
  });

  test("a single same-named entry elsewhere does not lend its risk (effect-free overload, field triggers)", () => {
    const risk: RoutineRisk = { level: "commits", summary: "commits", commits: true, writes: [], errors: false, ui: false, unresolved: 0 };
    const at = (objectType: string, display: string, line: number) =>
      ({ display, objectType, objectId: 50990, file: "src/RiskOps.Codeunit.al", line, risk });
    // Foo(A) at 3-6 has no effects (no entry); Foo(A;B) at 8-11 commits.
    const overloads = [at("codeunit", "Foo", 8)];
    expect(findRisk(overloads, { ...subject("Foo", 3), endLine: 6 })).toBeUndefined();
    expect(findRisk(overloads, { ...subject("Foo", 8), endLine: 11 })?.level).toBe("commits");
    // Field 1 OnValidate throws; field 2 OnValidate (14-16) is empty.
    const triggers = [at("table", "Amount.OnValidate", 9)];
    const trigger = (startLine: number, endLine?: number) => ({ ...subject("Amount.OnValidate", startLine, 1), endLine });
    expect(findRisk(triggers, trigger(14, 16))).toBeUndefined();
    // A same-named trigger later in the file (line 20) must not match a bounded 14-16 span.
    expect(findRisk([at("table", "Amount.OnValidate", 20)], trigger(14, 16))).toBeUndefined();
    expect(findRisk(triggers, trigger(8, 12))?.level).toBe("commits");
  });

  test("sorts commits > writes > error-ui > none, stable within a level", () => {
    const items = ["Double", "CheckAmount", "ResetAmount", "PostOrder", "Missing"].map((name, i) => ({
      name, risk: findRisk(entries, subject(name, 0)), i,
    }));
    expect(sortByRisk(items).map((x) => x.name)).toEqual(["PostOrder", "ResetAmount", "CheckAmount", "Double", "Missing"]);
  });

  test("rejects another kind or schema major", () => {
    expect(() => parseAlSemDigest(JSON.stringify({ ...JSON.parse(recorded), kind: "prove" }))).toThrow("not 'digest'");
    expect(() => parseAlSemDigest(JSON.stringify({ ...JSON.parse(recorded), schemaVersion: "99.0.0" }))).toThrow("not supported");
  });

  test("provider fails soft: missing alsem and bad output become one warning", async () => {
    const missing = createAlSemRiskProvider({}, async () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); });
    const a = await missing(fixture, ["src/RiskOps.Codeunit.al"]);
    expect(a.entries).toEqual([]);
    expect(a.warnings).toHaveLength(1);
    expect(a.warnings[0]).toContain(ALSEM_ENV_VAR);

    const garbage = createAlSemRiskProvider({}, async (_bin, args) => { writeFileSync(args[args.indexOf("--out") + 1]!, "not json"); });
    expect((await garbage(fixture, ["x.al"])).warnings).toHaveLength(1);
  });

  test("provider passes each changed file as --file", async () => {
    let seen: string[] = [];
    const provider = createAlSemRiskProvider({ [ALSEM_ENV_VAR]: "alsem-x" }, async (bin, args) => {
      seen = [bin, ...args];
      writeFileSync(args[args.indexOf("--out") + 1]!, recorded);
    });
    const digest = await provider(fixture, ["a.al", "b.al"]);
    expect(digest.entries.length).toBe(4);
    expect(seen[0]).toBe("alsem-x");
    expect(seen.filter((a) => a === "--file")).toHaveLength(2);
  });

  test.skipIf(!pinnedAlsem)("live (pinned al-sem): the digest equals the recorded one, dependency writes included", async () => {
    const provider = createAlSemRiskProvider({ [ALSEM_ENV_VAR]: pinnedAlsem });
    expect(await provider(fixture, ["src/RiskOps.Codeunit.al"])).toMatchObject({ entries, warnings: [] });
    const workspace = dependencyWorkspace(join(fixture, "../alsem-dep-writes"));
    try {
      const digest = await provider(workspace, ["src/DepWrites.Codeunit.al"]);
      expect(digest.warnings).toEqual([]);
      const risk = digest.entries.find((e) => e.display === "StoresThroughDependency")!.risk;
      expect({ ...risk, writes: risk.writes.sort() }).toMatchObject(dependencyWrites);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
