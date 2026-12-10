# Vispho credits — verification and validation

Course project for **SEN4013 Software Verification and Validation** (Bahçeşehir University, 2026–2027 Fall).
Batuhan Arda — 2368567.

The system under test is the credit management module of [Vispho](#about-the-code), an AI image and
video generation platform: granting, spending, refunding and expiring credits, and subscription plan
periods. This repository is a standalone, runnable extract of that module together with all the
tests written for the project.

## Results

| Measure | Existing tests | After this project |
|---|---|---|
| Automated tests | 75 | 195 (75 existing + 120 new) |
| Branch coverage | 86.02% (117/136) | 100% (147/147) |
| Statement coverage | 95.71% | 100% |
| Mutation score (same 50 mutants) | 68% (34/50) | 98% (49/50) |
| Test incidents | — | 4 faults, all fixed in this extract; 3 smaller incidents left open (see the report) |

The one surviving mutant is an equivalent mutant. The totals of branches grew because the fixes
added code.

## What is where

| Path | Content |
|---|---|
| `src/` | The module under test (`credits.service.ts`, `plan-periods.service.ts`, `add-months.ts`), with the four input-validation fixes applied |
| `tests/credits.*.test.ts`, `tests/plan-periods.service.test.ts` | The 75 tests that already existed in Vispho — the regression baseline, unchanged |
| `tests/vv-functional.test.ts` | Functional tests: equivalence partitioning and boundary value analysis (73 tests, ids `FT-…`) |
| `tests/vv-structural.test.ts` | Structural tests: the branches the existing tests never executed (25 tests, ids `ST-…`) |
| `tests/vv-state.test.ts` | Model-based tests: state transitions of a credit lot (`SM-…`) and random operation sequences against a reference model (`MB`) (22 tests) |
| `scripts/mutation.mjs` | Mutation testing: 50 manually specified mutants, applied one at a time |
| `vv-evidence/` | The unmodified snapshot of `src/`, the patch with the fixes, the test output before and after the fixes, and both mutation results |
| `support/` | Small stand-ins for the internal packages the module imports (logger, database client, metrics, error classes) |
| `prisma/` | The five credit tables and their CHECK constraints |

## Running it

Requirements: Node.js 22 or newer and Docker.

```bash
cp .env.example .env      # local test database address
npm install
npm run db:up             # PostgreSQL 16 in Docker, port 5440
npm run prisma:generate
npm test                  # all 195 tests
npm run test:coverage     # tests + coverage (HTML report in coverage/index.html)
npm run test:original     # the 75 existing tests only
npm run test:vv           # the 120 tests added in this project
npm run mutation:original # 50 mutants against the existing tests
npm run mutation:full     # 50 mutants against all tests
npm run db:down
```

The tests run against a real PostgreSQL database with the real schema, constraints and
transactions. The database client is replaced by a stub only in four tests that target race and
write-failure branches; one more test stubs a single service method.

## Faults found

All four were found by testing the invalid input classes and are fixed here by validating the
input before anything is written (`vv-evidence/02-incident-fixes.patch`).

| Id | Fault | Found by |
|---|---|---|
| INC-01 | A negative charge was accepted and increased the balance | `FT-CH-10`, `FT-CH-11` |
| INC-02 | Fractional amounts were silently truncated | `FT-CH-12`, `FT-GR-11` |
| INC-03 | A purchase of 0 credits was accepted and wrote an empty lot | `FT-PU-04` |
| INC-04 | Invalid values were rejected only by a database constraint, with a raw driver error | `FT-PU-05`, `FT-PP-04` to `FT-PP-06`, `FT-CH-11` |

## About the code

Vispho is my own project. Only the credit module is published here: payment-provider code,
authentication and the user interface are not part of this extract. `src/` and the three original
test files are byte-identical to the snapshot commit named in `SNAPSHOT_COMMIT`, apart from the
fixes listed above. Comments in the original source are partly in Turkish.

## Use of AI

Claude Code (Anthropic) was used as an implementation and writing assistant under my direction,
both for Vispho itself and for this project. The details are in the Student AI Declaration
included in the project report.

## License

Published for course evaluation. All rights reserved.
