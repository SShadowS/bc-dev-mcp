# alsem-dep-writes fixture

A workspace codeunit that writes two dependency tables through one dependency call
(`Dep Store.Store`, in `tests/fixtures/alsem-deps-packages.ts`). al-sem's digest groups such writes
into one row that lists its tables in `resources` instead of naming one in `detail`; a reader that
only looks at `detail` reports "unknown table". `tests/core/risk.test.ts` and
`tests/core/test-order-static.test.ts` replay `digest.json` and run al-sem live.

`digest.json` is `alsem digest . --file src/DepWrites.Codeunit.al --format json --deterministic` on
a copy of this folder plus those packages. Re-record: `bun scripts/record-alsem-fixtures.ts`.
