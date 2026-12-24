#!/usr/bin/env bun
// Re-records every al-sem fixture under tests/fixtures: bun scripts/record-alsem-fixtures.ts [path to alsem]
// Without a path it uses the al-sem the server would (BC_DEV_ALSEM, PATH, cache, pinned download).
// Run it after scripts/pin-alsem.ts, then read the diff: a changed value is a changed answer.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { alsemVersionOf, createAlSemResolver } from "../src/core/alsem-binary";
import { PERF_DETECTORS } from "../src/core/hotspot-explain";
import { dependencyWorkspace } from "../tests/fixtures/alsem-deps-packages";

const root = join(import.meta.dir, "..");
const fixtures = join(root, "tests/fixtures");
const alsem = process.argv[2] ?? await createAlSemResolver({
  env: process.env, platform: process.platform, arch: process.arch, fetchFn: fetch, versionOf: alsemVersionOf, log: console.error, now: Date.now,
}).binary();

/** Runs alsem and returns stdout. Exit 2 with a JSON answer (unmatched, ambiguous, unknown) is a normal result. */
function run(cwd: string, ...args: string[]): string {
  const r = spawnSync(alsem, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0 && !(r.status === 2 && r.stdout.startsWith("{"))) throw new Error(`alsem ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}
function record(file: string, text: string): string {
  writeFileSync(join(fixtures, file), text);
  return text;
}
const query = (cwd: string, what: string, flag: string, value: string) =>
  run(cwd, "query", what, ".", flag, value, "--format", "json", "--deterministic");
const appIdOf = (dir: string): string => JSON.parse(readFileSync(join(dir, "app.json"), "utf8")).id;

// alsem-prove
const prove = join(fixtures, "alsem-prove");
for (const name of ["Post", "Validate", "Overloaded", "Nope"]) {
  const payload = JSON.parse(record(`alsem-prove/recorded/effects.${name.toLowerCase()}.json`, query(prove, "effects", "--routine", `Asp Work.${name}`))).payload;
  if (payload.routine.resolution !== "resolved") continue;
  for (const question of ["may-commit", "throws-error", "reaches-ui"]) {
    record(`alsem-prove/recorded/prove.${name.toLowerCase()}.${question}.json`, run(prove, "prove", ".", payload.routines[payload.routine.routine].stableId, question, "--deterministic"));
  }
}

// record-writes
const writes = join(fixtures, "record-writes");
const routines = new Map<string, string>();
for (const [file, table] of [["table", `${appIdOf(writes)}/table/50170`], ["unknown", "unknown"], ["unmatched", "Nope"]] as const) {
  const payload = JSON.parse(record(`record-writes/recorded/touches.${file}.json`, query(writes, "touches", "--table", table))).payload;
  for (const r of payload.up?.routines ?? []) routines.set(r.display, r.stableId);
}
for (const [display, stableId] of routines) record(`record-writes/recorded/effects.${display}.json`, query(writes, "effects", "--routine", stableId));

// alsem-risk
record("alsem-risk/digest.json", run(join(fixtures, "alsem-risk"), "digest", ".", "--file", "src/RiskOps.Codeunit.al", "--format", "json", "--deterministic"));

// alsem-order (demos/order-pollution)
const demo = join(root, "demos/order-pollution");
record("alsem-order/digest.json", run(demo, "digest", ".", "--file", "src/OrderPollutionTests.Codeunit.al", "--format", "json", "--deterministic"));
record("alsem-order/touches-50160.json", query(demo, "touches", "--table", `${appIdOf(demo)}/table/50160`));
record("alsem-order/touches-unknown.json", query(demo, "touches", "--table", "unknown"));

// alsem-hotspots
record("alsem-hotspots/analyze.json", run(join(fixtures, "alsem-hotspots"), "analyze", "ws", "--format", "json", "--with-evidence", "--single-app", "--deterministic", "--detector", PERF_DETECTORS.join(",")));

// call graphs
run(join(fixtures, "test-selection-acceptance"), "graph", ".", "--out", "call-graph.al-sem.jsonl");
const withDependencies = (name: string, record: (workspace: string) => void) => {
  const workspace = dependencyWorkspace(join(fixtures, name));
  try { record(workspace); } finally { rmSync(workspace, { recursive: true, force: true }); }
};
withDependencies("test-selection-alsem-deps", (ws) =>
  run(ws, "graph", ".", "--out", join(fixtures, "test-selection-alsem-deps/call-graph.al-sem.jsonl")));

// alsem-dep-writes
withDependencies("alsem-dep-writes", (ws) =>
  record("alsem-dep-writes/digest.json", run(ws, "digest", ".", "--file", "src/DepWrites.Codeunit.al", "--format", "json", "--deterministic")));
console.log(`recorded with ${run(root, "--version").trim()} (${alsem})`);
