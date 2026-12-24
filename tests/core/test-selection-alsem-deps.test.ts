import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { discoverAlProcedureIdentities, discoverTestMethodIdentities, type AlProcedureDiscoveryResult, type TestMethodIdentity } from "../../src/core/al-procedures";
import { ALSEM_ENV_VAR, createAlSemCallGraphProvider, parseAlSemCallGraphJsonl, type CallGraph } from "../../src/core/call-graph";
import type { GitChangeSet } from "../../src/core/git-changes";
import { selectTests } from "../../src/core/test-selection";
import { dependencyWorkspace } from "../fixtures/alsem-deps-packages";
import { pinnedAlsem } from "../fixtures/pinned-alsem";

// Dependencies from the consumer's side (al-sem spec 2026-10-13 §6, §11.5): a workspace over a
// source-shipping dependency (XDep) and a symbol-only one (SymLib). The offline tests replay the
// recorded `alsem graph` output (tests/fixtures/test-selection-alsem-deps/call-graph.al-sem.jsonl,
// recorded from this fixture plus writeDependencyPackages); the live test re-runs the
// pinned al-sem.
const fixture = resolve("tests/fixtures/test-selection-alsem-deps");
let discovered: AlProcedureDiscoveryResult;
let tests: TestMethodIdentity[];
let graph: CallGraph;

beforeAll(async () => {
  discovered = await discoverAlProcedureIdentities(fixture, readdirSync(join(fixture, "src")).map((f) => `src/${f}`));
  tests = (await discoverTestMethodIdentities(fixture)).methods;
  graph = parseAlSemCallGraphJsonl(readFileSync(join(fixture, "call-graph.al-sem.jsonl"), "utf8"));
});

/** A change set editing the first body line of `Object.Procedure`. */
function changeOf(target: string): GitChangeSet {
  const p = discovered.procedures.find((c) => `${c.objectName}.${c.name}` === target);
  if (!p) throw new Error(`no procedure ${target}`);
  return {
    baseRef: "HEAD", mergeBase: "abc", head: "workingTree",
    files: [{ relativeFile: p.relativeFile, ranges: [{ start: p.startLine + 1, end: p.startLine + 1 }] }],
    nonAlFiles: [], unresolvedAlFiles: [],
  };
}
const select = (target: string) => selectTests({ changes: changeOf(target), discovered, tests, graph, coverageMap: null });

describe("selection across dependencies (recorded al-sem graph)", () => {
  test("meta states each dependency's source", () => {
    expect(graph.meta!.apps.map((a) => [a.name, a.source]).sort()).toEqual([["SymLib", "symbolOnly"], ["XDep", "embedded"]]);
  });

  test("a source-shipping dependency is precise: its body raises the event the workspace handles", () => {
    const result = select("Ws Hooks.Handled");
    expect(result.selection.map((s) => [s.method, s.reason]).sort()).toEqual([["InsertItem", "event"], ["WorkRaises", "event"]]);
    expect(result.fallbackToAll).toBe(false);
  });

  test("a symbol-only dependency reaches its subscriber only through its callbacks hub: dynamic, with a warning", () => {
    const result = select("Ws Hooks.SymHandled");
    expect(result.selection.map((s) => [s.method, s.reason])).toEqual([["ComputeSym", "dynamic"]]);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("SymLib");
    expect(warnings).toContain("relies on al-sem's stated assumptions");
  });

  test("a dependency table's platform event and a table-extension trigger select the test whose Insert raises them", () => {
    for (const target of ["Ws Hooks.AfterInsert", "Ws Hooks.ExtAfterInsert"]) {
      const result = select(target);
      expect(result.fallbackToAll).toBe(false);
      expect(result.selection.map((s) => [s.method, s.reason])).toEqual([["InsertItem", "event"]]);
    }
  });
});

test.skipIf(!pinnedAlsem)("live (pinned al-sem): the provider builds the same structure as the recorded graph", async () => {
  const work = dependencyWorkspace(fixture);
  try {
    const live = await createAlSemCallGraphProvider({ [ALSEM_ENV_VAR]: pinnedAlsem })(work);
    const shape = (g: CallGraph) => g.nodes.map((n) => `${n.kind}:${n.objectName}.${n.memberName ?? n.hub ?? ""}:${(n.hiddenCallers ?? []).join(",")}`).sort();
    expect(shape(live)).toEqual(shape(graph));
    expect(live.edges.length).toBe(graph.edges.length);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 60_000);
