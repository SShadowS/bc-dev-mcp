import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAlSemBreakEffects, runForStdout, type StdoutRunner } from "../../src/core/break-effects";
import { pinnedAlsem } from "../fixtures/pinned-alsem";

const FIX = resolve(import.meta.dir, "../fixtures/alsem-prove");
const rec = (name: string) => readFileSync(join(FIX, "recorded", name), "utf8");

/** Replays recorded alsem output keyed by (subcommand, routine selector/stable id, question). */
function replay(calls: string[][] = []): StdoutRunner {
  const ids = new Map<string, string>();
  for (const m of ["post", "validate"]) {
    const { routine, routines } = JSON.parse(rec(`effects.${m}.json`)).payload;
    ids.set(routines[routine.routine].stableId, m);
  }
  return async (_binary, args) => {
    calls.push(args);
    if (args[0] === "query") {
      const sel = args[args.indexOf("--routine") + 1]!;
      const key = sel.split(".")[1]!.toLowerCase();
      return { stdout: rec(`effects.${key}.json`) };
    }
    return { stdout: rec(`prove.${ids.get(args[2]!)}.${args[3]}.json`) };
  };
}

const frame = (methodName: string, inWorkspace = true) => ({ project: FIX, objectName: "Asp Work", methodName, inWorkspace });

describe("break effects", () => {
  test("resolved routine: writes + three proofs with obligations", async () => {
    const calls: string[][] = [];
    const out = await createAlSemBreakEffects({}, replay(calls))(frame("Post"));
    expect(out.status).toBe("ok");
    expect(out.tableWrites).toEqual([{ op: "Insert", table: "Asp Entry", via: "direct", temporary: "known(false)" }]);
    expect(out.proofs?.mayCommit).toMatchObject({ answer: "yes", coverageComplete: true, unresolvedCallsites: 0 });
    expect(out.proofs?.throwsError.answer).toBe("yes"); // the Insert raises an error itself when the record exists
    expect(out.proofs?.reachesUi.answer).toBe("no");
    expect(out.limits?.some((l) => l.includes("runtime errors"))).toBe(true);
    expect(calls.filter((c) => c[0] === "prove").map((c) => c[3]).sort()).toEqual(["may-commit", "reaches-ui", "throws-error"]);
  });

  test("reads in the effects list (Get, FindLast) are not table writes", async () => {
    // WIRE: `alsem query effects` lists every DB operation, reads included (recorded:
    // Get + Modify). Live 2026-10-13 a break in RealWrite reported FindLast as a write.
    const adjust = readFileSync(resolve(import.meta.dir, "../fixtures/record-writes/recorded/effects.Adjust.json"), "utf8");
    const out = await createAlSemBreakEffects({}, async (_b, args) =>
      ({ stdout: args[0] === "query" ? adjust : rec(`prove.post.${args[3]}.json`) }))(frame("Adjust"));
    expect(out.status).toBe("ok");
    expect(out.tableWrites).toEqual([{ op: "Modify", table: "RW Ledger", via: "direct", temporary: "known(false)" }]);
  });

  test("overloads are reported as candidates, no proofs", async () => {
    const out = await createAlSemBreakEffects({}, replay())(frame("Overloaded"));
    expect(out.status).toBe("ambiguous");
    expect(out.candidates).toHaveLength(2);
    expect(out.proofs).toBeUndefined();
  });

  test("unmatched routine", async () => {
    expect((await createAlSemBreakEffects({}, replay())(frame("Nope"))).status).toBe("unmatched");
  });

  test("symbol-only frame makes no call", async () => {
    const calls: string[][] = [];
    const out = await createAlSemBreakEffects({}, replay(calls))(frame("Post", false));
    expect(out.status).toBe("symbolOnly");
    expect(calls).toHaveLength(0);
  });

  test("alsem missing: soft status, one warning only", async () => {
    const provider = createAlSemBreakEffects({}, async () => ({ stdout: "", notFound: true }));
    const first = await provider(frame("Post"));
    const second = await provider(frame("Post"));
    expect(first).toMatchObject({ status: "unavailable" });
    expect(first.warning).toContain("BC_DEV_ALSEM");
    expect(second.status).toBe("unavailable");
    expect(second.warning).toBeUndefined();
  });

  test("unknown schema major fails soft", async () => {
    const bumped = JSON.stringify({ ...JSON.parse(rec("effects.post.json")), schemaVersion: "99.0.0" });
    const out = await createAlSemBreakEffects({}, async () => ({ stdout: bumped }))(frame("Post"));
    expect(out.status).toBe("failed");
    expect(out.message).toContain("not supported");
  });

  test("wrong kind fails soft", async () => {
    const out = await createAlSemBreakEffects({}, async () => ({ stdout: rec("prove.post.may-commit.json") }))(frame("Post"));
    expect(out.status).toBe("failed");
  });
});

describe.skipIf(!pinnedAlsem)("break effects (live, pinned al-sem)", () => {
  test("every recorded routine gets the same answer live", async () => {
    const live = createAlSemBreakEffects({ BC_DEV_ALSEM: pinnedAlsem }, runForStdout);
    for (const routine of ["Post", "Validate", "Overloaded", "Nope"]) {
      expect(await live(frame(routine))).toEqual(await createAlSemBreakEffects({}, replay())(frame(routine)));
    }
  }, 60_000);
});
