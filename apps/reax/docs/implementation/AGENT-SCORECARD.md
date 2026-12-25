# Agent scorecard

One row per item, kept by task-master (`.claude/agents/task-master.md` defines the columns). The
rows for Waves 1 and 2 and W3-0a were written on 2026-12-24 from `EXECUTION-STATE.md` and
`DECISION-LOG.md` only. "Not recorded" means those files don't say; nothing was estimated.

- **Findings per round** are classed code, test or text. Where the record doesn't name a class, the
  class here is read from the finding's description.
- **Escaped defects** are findings a review missed that CI, the user or a later round found.
- **Over budget** counts passes over the D-47 budget or `maxTurns`. D-47 dates from 2026-11-03, after
  RUN was parked; earlier items had no budget.
- **Times and tokens** are approximate. C is coding-agent, R is reviewer-debugger, and the number is
  the round. Task-master's cost is recorded only where a row names it.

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

## The 0.1.0 milestone (finished)
Times are wall time of the agent's run, tokens and tool calls as the harness reported them; "not recorded"
where nobody wrote them down. "1.10 M" is 1.10 million tokens. Blockers were found by the reviewer unless
the row says otherwise.

| Item | Rounds to PASS | Findings per round | Escaped defects | Hard-limit incidents | Over budget | Wall time and tokens |
|---|---|---|---|---|---|---|
| M0: honest coverage and bounds (`e83c780`) | no PASS: 2 FAILs; landed by D-63, the seven blockers still open went to M6. Check of the last four fixes: code and tests right, FAIL on two ledger titles only (D-21, not a round) | R1: 5 blockers. Found while fixing: code (repeated names dropped while the result said complete). R2: 9 blockers: code (8), text (1); also test (four guards that no test fails without). Check: text (2) | the item is itself one: false "complete", unmarked text and unbounded reads that the NAT reviews missed (code; found by M5's author). 8 more, by R2: older than the milestone, so R1 missed them (code). 1, by CI: its tests could not remove their folder on Windows (test; `85debf3`) | 3: a reviewer's `find /` walked names under `/root`; the coding-agent's `npx` downloaded and ran two unrelated packages; the R2 reviewer ran `go version` before setting its own `HOME` | not recorded | rounds not recorded; the check 23 min / 254k; the Windows fix's review 7 / 63k |
| M1: `reax mcp` (`6c742fa`) | 3 | R1: 4 blockers. R2: 2 blockers. R3 PASS | none recorded | none recorded | not recorded | not recorded |
| M2: `reax` command, rehearsal (`6c742fa`) | 1 | R1 PASS | none recorded | none recorded | not recorded | not recorded |
| M3: `reax doctor` (`6c742fa`) | 2 | R1: 1 blocker. R2 PASS | 1, found while recording: `RX-DOCTOR/failures` had no `[+…]` test (test; since added) | none recorded | not recorded | not recorded |
| M4: runbook and its test (`6c742fa`) | 1 | R1 PASS, then page fixes | none recorded | none recorded | not recorded | not recorded |
| M5: `FULL-IMPLEMENTATION.md` (`3ebc4eb`) | 1 review: FAIL on text only (D-21, not a round), then a narrow check: one paragraph still wrong, replaced with the reviewer's text | R1: text. Narrow check: text (the end of the README's "Jobs" paragraph) | none recorded | 3: `ls` of the real reax home by task-master (denied); the reviewer, and task-master in the records pass, each read one of their own outputs that the harness had saved under the real `~/.claude` | not recorded | reviews not recorded; task-master for the landing 8 min / 180k |
| M6: wrong answers older than the milestone | 4 FAILs over the whole item, counted for each part by the Orchestrator (EXECUTION-STATE, **Hard limits**). m6f2, m6f3, m6f4, m6g2, m6g3, m6i, m6j and m6k passed at their first review | R1 (M6a to M6e): 6 of 7 reviewers failed it: code, and text in one. m6f1: text only (D-21). m6f5, m6g1: code. m6h: code, from a wrong rule in the work order | escaped from the older reader items (NAT) and found by the Orchestrator, not by a review: four kinds of wrong answer in ordinary files (chained PE entries, function sizes, symbol versions, wasm names), by comparing with independent tools (code). Escaped from M6's reviews: long section names of cut Windows files, by its damaged files (code; m7i). Left as follow-ups although ordinary tools produce them: four kinds of wrong answer, found when task-master asked why and the Orchestrator tried them on real builds (code; m6j, m6k) | see EXECUTION-STATE, **Hard limits**: Go run with the real `HOME` (m6f1), the reax home named and first bytes read (the `records` reviewer), searches over the whole disk | the 4-hour time box; M6b 61 min of 60; M6e 39 of its 15; M6b resumed twice | builders: M6a 47 min / 141k; M6b 61 / 329k and 18 / 207k; M6c 49 / 322k and 20 / 210k; M6d 32 / 332k and 22 / 175k; M6e 39 / 242k. R1: 13 reviewers, 51 min / 3.07 M. m6f with m7d: 15 agents, 83 / 3.34 M. m6g: 7 agents, 58 / 1.74 M. m6h with m7g: 5 agents, 44 / 0.98 M. m6i: 2 agents, 36 / 549k. m6j and m6k: 4 agents, 45 / 1.15 M |
| M7: the comparison with Apple's tools, and its fixes | 2 FAILs, in m7d and m7e; m7a, m7b, m7c, m7f, m7g, m7h and m7i passed at their first review | m7d: code (a regression). m7e: code, test. m7i's reviewer: follow-ups only | 1, by the second run on a Mac: a wrong rule in the comparison itself (test; m7f) | see EXECUTION-STATE, **Hard limits**: `ps -C node` (m7c), a search over the whole disk (m7a's reviewer) | the 4-hour time box | M7 48 min / 138k; m7a and m7b 61 / 1.10 M; m7c 58 / 585k; m7d with m6f; m7e 87 / 765k; m7f 33 / 485k; m7g with m6h; m7h 18 (builder) / 250k, not counting its run before the container restarted; m7i 15 / 361k |
| Public texts; the Orchestrator's changes while merging (light path) | text only, both (D-21) | text (7 untrue sentences, 6 of them older than the item); text (1) | none recorded | 1: the checker ran commands before setting `HOME` | none | 29 min / 559k; 12 / 255k |
| The merge before landing (`758982f`), narrow review | 1 | code (1, older than M6: m8c); text (5, in the commit message) | none recorded | see EXECUTION-STATE, **Hard limits** | none | 2 reviewers and 2 verifiers, 18 min / 731k |
| M8: wrong answers on ordinary files that the last checks found (m8a to m8e, m8g to m8i) | m8a, m8b, m8d, m8g and m8h passed at their first review. m8c and m8e: FAIL on text only (D-21, not a round). m8i: FAIL on a CI check, already corrected on the merge; the Orchestrator counted no round (EXECUTION-STATE, **Hard limits**) | m8c, m8e: text. m8i: test (two older tests lacked the new notes). Each found by the part's reviewer and reproduced by a second one. The merge's review: text (one, D-21), and follow-ups | M8 is itself made of them, all older than it (code). Found by m6k's reviewer (typed references), the Orchestrator's comparisons (`_IO_puts`, load configuration, Windows tables, build attribute notes), task-master while recording (esbuild), m8c's reviewer (m8i's three points) and m8e's builder and reviewer (`/usr/bin/age`). Escaped from m8i's review and found by the merge's: `search.symbols` lacked m8i's note (code) | see EXECUTION-STATE, **Hard limits**: `git reset --hard` in a scratch clone (m8h's reviewer), searches over the whole disk (m8d's builder, m8c's reviewer), calls before `HOME` was set | none over D-47's limits. Over the shorter limits of the orders: m8i's builder 34 min of 25 and its reviewer 22 of 12, m8h's reviewer 20 of 12, m8g's 19 of 10, the reviewers of m8a, m8b and m8c 19, 20 and 24 of 15, m8d's 12 of 10, m8e's 21 of 20 | m8a with m8b: 4 agents, 38 min / 1.01 M; m8c: 3, 51 / 528k; m8d: 2, 23 / 338k; m8e: 3, 54 / 778k; m8g: 2, 30 / 384k; m8h: 2, 40 / 407k; m8i: 3, 66 / 769k. Parts together: 19 agents, 1,237 tool calls, 4.21 M, 03:41 to 05:50 UTC. The merge's review: 4 agents, 25 min, 247 tool calls, 962k |
| M8's last corrections and the version step, narrow check before the landing | one PASS; one FAIL on text only (D-21, not a round) | text (1: the title of `RX-1/coverage-overview`) | 2: an older test did not know a new note, found by the full run at the same time (test; its file was in neither the Orchestrator's shorter run nor the check's order); a second reason why that title was untrue, found by the next check (text) | no hard limit; see EXECUTION-STATE, **Hard limits**: npm's own update check over the network, jobs with `&` | none | 2 reviewers, 10 min / 313k, 71 tool calls |
| M8's two corrected texts, narrow check | FAIL on text only (D-21, not a round) | text (1: the new title of `RX-1/coverage-overview`) | 1, found by the last narrow check: further reasons why that title was untrue (text) | none recorded | none | 1 reviewer, 9 min / 105k, 25 tool calls |
| M8's last two notes (06:22 UTC), narrow check | 1 | PASS; 3 follow-ups, all taken up at once | 1, found by the task-master of the closing pass: `search.symbols` said nothing when it found only some of the names (code; `20b7721`) | none recorded | none | 1 reviewer, 7 min / 83k, 33 tool calls |
| M8's last wording of that title and those notes, narrow check | the notes, a condition and three tests PASS; the title FAIL on text only (D-21, not a round) | text (1: the title of `RX-1/coverage-overview`, the third time); 3 follow-ups, one of them (a test) taken up by `20b7721` | none recorded | none | none over D-47's limits; 13 min of the 6 in its order | 1 reviewer, 13 min / 257k, 45 tool calls |
| After M8: the note of `search.symbols` with every answer (`20b7721`, light path) | 1 | PASS; 2 follow-ups, both known before | none recorded | none | none | 1 reviewer, 7 min / 152k, 43 tool calls |
| After M8: the note on the names a WebAssembly module's symbol list leaves out (`82ada13`) | 1 | PASS; 3 follow-ups, one of them older | none recorded | no hard limit; see EXECUTION-STATE, **Hard limits**: calls before `HOME` was set | none | builder and reviewer together 17 min / 263k, 75 tool calls |
| After M8: time limits in tests, first solution (a helper that measures the machine's speed) | no PASS: 1 FAIL; dropped | test (1: a slow lookup could pass); 5 follow-ups | none recorded | no hard limit; see EXECUTION-STATE, **Hard limits**: npm's own update check over the network | builder 17 min of the 12 in its order; reviewer 30 of 10, which is all that D-47 allows | builder and reviewer together 47 min / 253k, 73 tool calls |
| After M8: time limits in tests, five times as high on an Intel Mac (`06b3736`, written by the Orchestrator), review and narrow check | findings in text only, both times (D-21, not a round); the last wording not checked again | text (2 inexact sentences, then 4 phrases); 6 follow-ups | the item is itself one: a time limit too low for the Intel Mac, found by CI on `2e8c5fa` (test) | no hard limit; see EXECUTION-STATE, **Hard limits**: calls before `HOME` was set | none over D-47's limits; the review 13 min of the 12 in its order, the narrow check 19 of 8 | 2 reviewers, 31 min / 389k, 108 tool calls |
| Closing records, first pass (task-master) | not reviewed | none recorded | none recorded | none | none | 11 min / 238k |
| Closing records, second pass (task-master) | not reviewed | none recorded | none recorded | none | none | 12 min / 136k, 59 tool calls |
| Closing records, third pass (task-master) | one check of the text by reviewer-debugger (D-21, not a round) | text (17 places; a few were overtaken by facts recorded after the writer had finished) | none recorded | none | none over D-47's limits; its check 12 min of the 10 in its order | 14 min / 274k; its check 12 / 283k; 122 tool calls together |
| Closing records, closing pass (task-master) | one check of the text (D-21, not a round) | text (8 inexact sentences, corrected) | none recorded | no hard limit; see EXECUTION-STATE, **Hard limits**: npm's own update check over the network | not recorded | writer and checker together 19 min / 436k, 102 tool calls |
| Closing records, last facts (task-master) | one check of the text (D-21, not a round) | text (4 inexact sentences, corrected) | none recorded | none | none over D-47's limits | writer and checker together 12 min / 298k, 66 tool calls |
| Closing records, the commits after M8 (task-master) | one check of the text (D-21, not a round) | text (3 inexact sentences in the list of incidents, corrected) | none recorded | no hard limit; see EXECUTION-STATE, **Hard limits**: calls before `HOME` was set, `git status` in the repository | none over D-47's limits | task-master and reviewer together 19 min / 489k, 94 tool calls |

The tokens recorded for M6, M7, the texts and the merge's reviews come to 18.0 million; M8's parts,
the review of its merge and the four narrow checks add 5.9 million; the builders and reviewers of
the three commits after M8 add 1.06 million.

- **Most common finding class:** code. A few reviews failed on text alone (M0's check, M5, m6f1, the
  public texts, m8c, m8e, the review of M8's merge, three of the narrow checks after it and both
  checks of the time limits).
- **Most common escaped defect:** wrong answers about ordinary files in readers that had been green in CI for
  weeks. No review of those readers found them; comparing with independent tools on ordinary files did.
- **Proposed change (not adopted):** the work-order template asks two things of every order that touches a
  reader: a comparison with an independent tool on ordinary files of the machine before the first review, and
  a trial of every new rule on all native files of the machine before the order is written.
