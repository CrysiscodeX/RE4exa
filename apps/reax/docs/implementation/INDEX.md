# reax implementation workspace

The durable state of the work to complete reax, so any session can resume from the last verified
checkpoint without re-analysing the repository. Start with `EXECUTION-STATE.md`.

| File | What it holds | Source of truth it points to |
|---|---|---|
| [EXECUTION-STATE.md](EXECUTION-STATE.md) | Done, active, blocked and next work packages; the restart point | itself |
| [MASTER-PLAN.md](MASTER-PLAN.md) | Every work package: requirements, dependencies, acceptance criteria | `../plan.md` (architecture) |
| [BASELINE.md](BASELINE.md) | The verified starting state and how it was measured | ledgers, test suite, CI |
| [DECISION-LOG.md](DECISION-LOG.md) | Engineering decisions and their reasons | itself |
| [BREADTH-COVERAGE.md](BREADTH-COVERAGE.md) | Every component and supporting subsystem: status, evidence, gaps, next package; the waves | ledgers, tests, CI parity report |
| [MISSING-CAPABILITIES.md](MISSING-CAPABILITIES.md) | Every capability row not yet tested, by component, with a check against the ledger | `../ledger/parity/` |
| [CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md) | Rows, tests and weak points per component (**generated** by `scripts/status.ts`) | `../ledger/` |
| [FULL-IMPLEMENTATION.md](FULL-IMPLEMENTATION.md) | In plain words: the known limits of 0.1.0, the work outstanding after it with a proposed order, and the benchmark checks A1 to A9 | the matrix, `BREADTH-COVERAGE.md` and `../ledger/` |
| [AGENT-SCORECARD.md](AGENT-SCORECARD.md) | Review rounds, findings and costs per item | itself |
| [ADVISOR-HANDOFF.md](ADVISOR-HANDOFF.md) | How the work is run, for a conversation that takes over | `CLAUDE.md` and `EXECUTION-STATE.md` |

Other registers live where they already are, rather than in copies here:

| Register | Where |
|---|---|
| Capability rows (357 rea and leanrea, plus reax's own) | `../ledger/parity/*.jsonl` |
| Weak points (244) | `../ledger/limitations/*.jsonl` |
| Security notes (SR-1 to SR-15 and later) | `../review-notes.md` |
| Per-row status from CI (covered, regressed, fixed) | CI parity job, `scripts/parity-check.ts` |
| Architecture and phases | `../plan.md` |
| Engine choices and licences | `../engine-research.md` |
| Operation reference (generated) | `../operations.md`, `../tools.json` |
| The user's first run on a Mac | `../FIRST-RUN-MAC.md` |

**Rules.** A component counts as done only when its tests pass in CI on every platform its rows
name. Nothing here is marked done by hand: the matrix is generated, and per-row status comes from
CI.
