# alsem-prove fixture

Tiny workspace app (ID range 50990-50999) for the break-effects enrichment (`src/core/break-effects.ts`).

`recorded/*.json` are real `alsem ... --deterministic` outputs, recorded with
al-sem 3.1.0 from this folder (`query.effects` schema 5.0.0, `prove` schema 2.11.0):

- `effects.<routine>.json`: `alsem query effects . --routine "Asp Work.<Routine>" --format json` (`post` resolved with one Insert, `validate` resolved with none, `overloaded` ambiguous, `nope` unmatched).
- `prove.<routine>.<question>.json`: `alsem prove . <stableId from effects> <question>`.

Re-record with `bun scripts/record-alsem-fixtures.ts` whenever the source or the al-sem pin changes. `prove` only accepts a bare name or stable id, so the code resolves via `query effects` first.
