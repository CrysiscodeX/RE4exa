# Agent scorecard

One row per item, kept by task-master (`.claude/agents/task-master.md` defines the columns). The
rows for Waves 1 and 2 and W3-0a were written on 2026-12-24 from `EXECUTION-STATE.md` and
`DECISION-LOG.md` only. "Not recorded" means those files don't say; nothing was estimated.

- **Findings per round** are classed code, test or text. Where the record doesn't name a class, the
  class here is read from the finding's description.
- **Escaped defects** are findings a review missed that CI, the user or a later round found.
- **Over budget** counts passes over the D-47 budget or `maxTurns`. D-47 dates from 2026-11-03, after
  RUN was parked; earlier items had no budget.
- **Times and tokens** are approximate. C is coding-agent, R is reviewer-debugger, and the number
  is the round. No task-master cost is recorded for any item.

## Wave 1

| Item | Rounds to PASS | Findings per round | Escaped defects | Hard-limit incidents | Over budget | Wall time and tokens |
|---|---|---|---|---|---|---|
| 0: three Wave 0 defects (`175f614`) | 1 | R1 PASS; follow-up: test (mutant M6 survives) | none recorded | none recorded | no budget yet | not recorded |
| 1: SBX (`1001fd7`) | 4 FAILs (the 4th round under D-19), then a D-21 narrow check PASS | R1 to R3: process cleanup (code; the split per round is not recorded). R4: text (B1) | none recorded | none recorded | no budget yet | not recorded |
| 2: ENG (`95c82c1`) | 2 | R1: test (four missing tests). R2 PASS | none recorded | none recorded | no budget yet | not recorded |
| 3: PM (`fb1e03e`, `d804135`) | 3, then a CI-fix review PASS | R1: code (NUL query), test. R2: test. R3 PASS | 1, by CI: the bench-live test's `reax.cmd` pattern failed on windows-2025 (test) | none recorded | no budget yet | not recorded |

- **Most common finding class:** code (SBX R1 to R3, PM R1), then test (ENG R1, PM R1 and R2).
- **Most common escaped defect:** only one is recorded, a test that failed only on windows-2025.
- **Proposed change:** the work order names each new guard with the test that covers it, since
  missing tests failed ENG and PM. Already adopted: the template's mutant list (D-47).

## Wave 2

| Item | Rounds to PASS | Findings per round | Escaped defects | Hard-limit incidents | Over budget | Wall time and tokens |
|---|---|---|---|---|---|---|
| W2-0: test gates, bench shim quoting (`ac70493`) | 1 | R1 PASS; follow-up: test (the NUL refusal) | none recorded | none recorded | no budget yet | not recorded |
| W2-1: DMN (`69dde2e`) | 3, then a D-21 narrow check PASS | R1: code. R2: code, test. R3 PASS, with text fixes | 1, by CI on `9d486ce`: a closed peer's slot was freed only on `'close'` (code; fixed by W2-4) | none recorded | no budget yet | not recorded |
| W2-2: SCH (`40467bd`) | 2 | R1: code (starvation), test (the model shared the flaw), text. R2 PASS | none recorded | none recorded | no budget yet | not recorded |
| W2-3 Part A: llvm-nm framing, `deferred` (`681fae9`) | 1 text-only FAIL, then a D-21 narrow check PASS | R1: text | none recorded | none recorded | no budget yet | not recorded |
| W2-3 Part B: COD disassembly | parked: 3 FAILs, then a 4th in the D-35 round | R1: code, test, text. R2: code. R3: test, text. R4 (D-35): code | 1, by a later round: R3 judged the code correct; R4 found the cut-dump bypass of the procedure-start check, in code the D-35 round did not change (code) | 5: an oracle step rewrote three keys (restored); `ls` of the real reax home by coding-agent; the same by a reviewer (denied); an out-of-scope `.github` edit (reverted); `status.ts` without `--check` (byte-identical) | no budget yet | not recorded |
| W2-4: DMN macOS flake (`32b13c6`, `b2f9be8`) | 2, then a CI-fix review PASS | R1: code, test. R2 PASS, with two advisories (W1 Windows pipes, W2 text) | 1, by CI: the half-close test raced the daemon's accept on windows-2025 (test) | none recorded | no budget yet | not recorded |
| W2-5: RUN | parked: 3 FAILs | R1: code, test, text. R2: code. R3: test, text | none recorded | none recorded (a mutant's leftover fixture processes were noted, not counted as an incident) | no budget yet | not recorded |
| W2-6: MOB | parked: 3 FAILs | R1: code, test. R2: code, test, text. R3: code, test, text | not recorded (whether R1 or R2 could have caught the later findings isn't stated) | 2: a reviewer looked up an unrelated process's working directory; a reviewer ran `pgrep -f`. Also a D-47 finding: C1 and C2 did not list their PIDs | none by the recorded times | C1 ~30 min / ~246k; C2 ~10 / ~60k; C3 ~12 / ~115k; R1 ~13 / ~117k; R2 ~7 / ~73k; R3 ~8 / ~82k |
| W2-7: SET (`884cad2`, `7925cb3`) | 3, then a CI-fix review PASS | R1: code. R2: code. R3 PASS; follow-ups: test (G1 to G3), text (T1, T2) | 1, by CI: `fixtures/set` checked out with CRLF on windows-2025 (test fixture) | none | none by the recorded times | C1 ~14 min / ~114k; C2 ~6 / ~50k; C3 ~10 / ~93k; CI fix ~5 / ~40k; R1 ~6 / ~73k; R2 ~7 / ~66k; R3 ~10 / ~85k; CI-fix review ~2 / ~28k |

- **Most common finding class:** code (a code finding in 14 of the 17 failed rounds listed above).
- **Most common escaped defect:** tests or fixtures that failed only on windows-2025 (W2-4, SET),
  as in Wave 1's PM.
- **Proposed change (not adopted):** the work-order template asks, for every new test and fixture,
  what differs on windows-2025 and macos-15 (line endings, pipes without half-close, accept timing).

## Wave 3 (in progress; the three closing lines come at its end)

| Item | Rounds to PASS | Findings per round | Escaped defects | Hard-limit incidents | Over budget | Wall time and tokens |
|---|---|---|---|---|---|---|
| W3-0a: bounded execution (`6f98014`, `a781347`) | 3 FAILs; split by the user (D-55): parts 1-3, 5 and 6 landed after a narrow re-check PASS; part 4 (`applyBudget`) parked | R1: code, text. R2: code. R3: code, test | none recorded | none | none by the recorded times | C1 ~27 min / 171k; C2 ~14 / ~60k; C3 ~15 / ~95k; R1 ~12 / 90k; R2 ~8 / 83k; R3 ~9 / 61k; the re-check and the landing not itemised |

## The 0.1.0 milestone (in progress; the three closing lines come at its end)
Reviewed locally, CI pending; M0 lands without a PASS (D-63). **Costs: [to fill: wall time and tokens
per agent].** Where the class of a finding was not recorded, only the number of blockers is given.

| Item | Rounds to PASS | Findings per round | Escaped defects | Hard-limit incidents | Over budget | Wall time and tokens |
|---|---|---|---|---|---|---|
| M0: honest coverage and bounds | no PASS: 2 FAILs; lands by D-63, with the seven blockers still open moved to M6. Check of the last four fixes: [to fill: M0 delta check] | R1: 5 blockers. Found while fixing: code (repeated names dropped while the result said complete). R2: 9 blockers: code (8), text (1); also test (four guards that no test fails without) | the item is itself one: false "complete", unmarked text and unbounded reads that the NAT reviews missed (code; found by M5's author). 8 more, by R2: its code faults are all older than the milestone, so R1 missed them (code) | 3: a reviewer's `find /` walked names under `/root`; the coding-agent's `npx` downloaded and ran two unrelated packages; the R2 reviewer ran `go version` before setting its own `HOME` | not recorded | to fill |
| M1: `reax mcp` | 3 | R1: 4 blockers. R2: 2 blockers. R3 PASS | none so far | none recorded | not recorded | to fill |
| M2: `reax` command, rehearsal | 1 | R1 PASS | none so far | none recorded | not recorded | to fill |
| M3: `reax doctor` | 2 | R1: 1 blocker. R2 PASS | 1, found while recording: `RX-DOCTOR/failures` had no `[+…]` test (test; since added) | none recorded | not recorded | to fill |
| M4: runbook and its test | 1 | R1 PASS, then page fixes | none so far | none recorded | not recorded | to fill |
| M5: `FULL-IMPLEMENTATION.md` | 1 review: FAIL on text only (D-21, not a round), then a narrow check: one paragraph still wrong, replaced with the reviewer's text | R1: text. Narrow check: text (the end of the README's "Jobs" paragraph) | none so far | 3: `ls` of the real reax home by task-master (denied); the reviewer, and task-master in the records pass, each read one of their own outputs that the harness had saved under the real `~/.claude` | not recorded | to fill |
