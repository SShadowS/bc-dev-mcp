# test-selection-alsem-deps fixture

A workspace over two dependencies, for selection with the al-sem engine across apps (al-sem spec
2026-10-13 §6). `tests/fixtures/alsem-deps-packages.ts` writes the dependency `.app` files at test
time; none is committed.

- `XDep` ships its source: `Dep Worker.Work` raises `Dep Events.OnWorked`, and the table `Dep Item`'s
  `OnInsert` raises it too. A workspace subscriber handles it.
- `SymLib` is symbol-only: `Sym Api.Compute` and the publisher `OnComputed`. A workspace subscriber
  handles it; its test reaches the subscriber only through SymLib's callbacks hub (`dynamic`).
- The workspace subscribes to `Dep Item`'s `OnAfterInsertEvent` and extends `Dep Item` with an
  `OnAfterInsert` trigger. al-sem 3.x routes `Item.Insert(true)` to both, so a change behind either
  selects `InsertItem` (al-sem 1.x did not, and the whole suite ran).

`call-graph.al-sem.jsonl` is `alsem graph` output on a copy of this folder plus those packages
(al-sem 3.1.0; re-record with `bun scripts/record-alsem-fixtures.ts`).
`tests/core/test-selection-alsem-deps.test.ts` replays it, and re-runs the pinned
al-sem live. The same shapes are al-sem's own cross-app test.
