# alsem-risk fixture

Source for the risk-annotation tests (`tests/core/risk.test.ts`). `digest.json` is the real
output of `alsem digest . --file src/RiskOps.Codeunit.al --format json --deterministic`,
recorded with al-sem 3.1.0 (digest schemaVersion 5.0.0). Re-record with `bun scripts/record-alsem-fixtures.ts`
whenever `src/` or the al-sem pin changes.

| Routine | Expected risk |
| --- | --- |
| `PostOrder` | commits; writes Risk Order |
| `ResetAmount` | writes Risk Order |
| `CheckAmount` | can throw an error |
| `Double` | none (an entry without effects) |

bc-dev-mcp digests whole changed files (`--file`) and joins to the changed procedures itself.
