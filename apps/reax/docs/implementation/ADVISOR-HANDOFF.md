# Advisor handoff

Read this first when a new conversation takes over advising on RE4exa. It says how the work is run
and where everything is. It holds no counts: take every number from the files named below.

## How the work is run
- **The builder** acts as the Orchestrator and runs three subagents defined in `.claude/agents/`:
  task-master, coding-agent and reviewer-debugger. A Claude Code cloud session (Linux) on this branch
  built 0.1.0 on 2026-12-24 and 25 (D-57).
- **Before that** the builder was a Claude Code CLI session on the user's MacBook, in `~/RE4exa`, and
  the cloud session only advised: it checked the CLI's pasted reports against the repository and
  gave the user the next command. The Mac still has uncommitted work and git stashes that are not
  visible from here: see `EXECUTION-STATE.md`, **Next**.
- **One builder at a time.** Since 0.1.0 the Mac's CLI may be used again. It starts with the update step
  of `FIRST-RUN-MAC.md`, which stashes uncommitted changes and pulls.
- **The user** answers questions and runs the steps agents may not do: anything touching the real
  home folder, `claude mcp add`, and live runs with their own Claude account.
- **The branch** is `claude/admiring-volta-uc87nj`. There are no pull requests.

## Where the state is
| Need | File |
|---|---|
| Standing rules (hard limits, loop, verdicts, proof, checklist) | `CLAUDE.md` at the repository root |
| What is done, active, next, parked; open follow-ups; incidents | `EXECUTION-STATE.md` (this folder) |
| Every decision, D-1 onwards, with the user's words | `DECISION-LOG.md` |
| Breadth items and their status | `BREADTH-COVERAGE.md` |
| Row counts (generated; never edited by hand) | `CAPABILITY-MATRIX.md` |
| Per-item review history and costs | `AGENT-SCORECARD.md` |
| Known limits of 0.1.0, work outstanding after it, benchmark checks A1 to A9 | `FULL-IMPLEMENTATION.md` |
| Parked work | `apps/reax/docs/parked/*.patch`, each with its base commit; the findings are in `EXECUTION-STATE.md`, **Parked** |
| The Mac first-run runbook | `apps/reax/docs/FIRST-RUN-MAC.md` |
| A visual status page for the user | the reax Readiness Report artifact, https://claude.ai/artifact/TD5Qbswhj4bRPETfcJC5vf |

## The current direction
- **Milestone:** the Mac first run, reax 0.1.0 (D-57), is finished. Its record is the last entry of
  **Done** in `EXECUTION-STATE.md`.
- **Waiting for the user:** their own first run with Claude on the Mac; their answers to the four questions
  under **Next** in `EXECUTION-STATE.md` (D-61, what may hold a release, is the first); and the choice of the
  next wave.
- **Working style (D-58):** reviews fail only on blockers; reversible choices are decided without
  asking; each item has a 4-hour time box; low-risk changes get one review pass. The hard limits in
  `CLAUDE.md` §1 are unchanged.
- **The recorded order after the first run:** re-triage the parked items under the severity rule (COD
  Part B has an open blocker and does not land as it stands), then SBX-W (Windows engine enforcement,
  design first), then the rest of Wave 3 of the breadth plan.

## How to advise
For a conversation that advises while another session builds:
- Check claims against the branch (`git fetch`, then read the files), not only the pasted report.
- Give one recommendation, then a command in a single copy-paste block. Keep the command short and
  calm; long all-capitals directives have been stopped by safety classifiers before.
- After each command, name the two or three things to check in the next report.
- Report rows as covered and tested-partial separately (D-30).
- The user wants plain, direct answers: no praise, no marketing language, no sugar-coating.
