# alsem-hotspots fixture

`ws/` is a one-codeunit AL workspace (`Slow Loop`, 50100) with database operations inside loops.
`analyze.json` is the real output of

```
alsem analyze ws --format json --with-evidence --single-app --detector <PERF_DETECTORS of src/core/hotspot-explain.ts>
```

recorded with al-sem 3.1.0 (`analyze-report` schema 2.0.0). It carries three findings: `d1` in
`SumLines` and `Unblock`, `d5` in `Unblock`. `tests/core/hotspot-explain.test.ts` replays it and
re-runs the pinned al-sem live.

Shapes this fixture pins: `primaryLocation.file` is `ws:<workspace-relative path>`, `line` is 1-based,
evidence `sourceAnchor.range` lines are 1-based, `confidence` is `{level}`, the fix is `fixHint`.
Re-record with `bun scripts/record-alsem-fixtures.ts`.
