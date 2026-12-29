# What is left after reax 0.1.0

Written 2026-12-24 for the user and for later sessions, updated 2026-12-25 when 0.1.0 was finished. It
lists the work that remains, why each part matters, what it waits for, and what done looks like.

**Trust these over this file.** The numbers here were read on those dates and will go stale:
- [CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md): row counts (generated). reax's own rows change
  weekly, so they are only there.
- [BREADTH-COVERAGE.md](BREADTH-COVERAGE.md): the status of each component.
- [The ledger](../ledger/): `parity/` lists the features of rea and leanrea, `limitations/` their
  known weak points and those of the projects reax learned from.
- [EXECUTION-STATE.md](EXECUTION-STATE.md): what is active, parked and open.

Short names such as COD or SBX-W are the component names in `BREADTH-COVERAGE.md`. D-n is an entry
in [DECISION-LOG.md](DECISION-LOG.md). "Done" also always means: tests pass in CI on every platform
the row names, checked against an independent tool where reax reports facts about a file.

**Changed on 2026-12-29:** rea, leanrea and the Kuna decompiler are now reachable through reax. This file
describes reax's own code as of 0.1.0; [MERGE-PLAN.md](MERGE-PLAN.md) says what the merge added.

## What 0.1.0 does
1. It reads files without running them: Linux, Windows, macOS and WebAssembly binaries, Go and Rust
   programs, AI model files, and the strings, bytes and entropy of any file.
2. Claude Code can use it: `reax mcp` offers 21 tools, one per operation, inside one folder.
3. It states whether each result is complete or partial, and marks text from the file as untrusted.
4. `reax setup`, `doctor` and `uninstall` handle Claude Code's configuration and check the machine.
5. It can store a file's symbols and search them later (`session.index`, `search.symbols`).

It does not disassemble or decompile, open archives or apps, read JavaScript, or run anything. The
sandbox, the LLVM adapter and the daemon are built and tested, but no tool uses the first two yet.

## Known limits of 0.1.0
- **Not yet used for real.** Its tests run in CI on Linux, Windows and both kinds of Mac. But nobody has
  used it in a live Claude session, by hand on the user's Mac, or by hand on Windows; the user's first run
  will be the first. While it was built, its answers about ordinary files were compared with
  independent tools: 300 Linux programs and libraries with GNU's `readelf`, 25 Windows files (18 of
  them from two npm packages, 7 small test programs) with `pefile`, and 364 files on a Mac with an
  Apple chip and 324 on an Intel Mac, most of them macOS's own programs, with Apple's tools. So were 324
  programs and libraries published in the Python and npm registries (94 for the Mac, 117 for Windows, 113
  for Linux and other systems). The names that Mac files export were read a second time by another program
  (1,324 files, or parts of files for one processor), 4,148 programs and libraries of a Linux system were
  checked for Go with Go's own tool, and 349 published files for Rust with a plain text search. The function
  addresses of 15 Go programs, of a small one built with nine versions of Go, and of 62 Go programs on Macs
  were compared with Go's own tools. What this found wrong is fixed, except what `EXECUTION-STATE.md` lists
  under **Open follow-ups**.
- **"Partial" is common.** It means that part of the file was not read or not listed, and
  `limitations` says which part. Often it is harmless: `inventory.native` shows 200 names per list
  unless asked for more, so about one in six real Linux programs and libraries comes out partial (of
  programs alone, about one in seven). In lists of over 100,000 names (10,000 for WebAssembly), the
  200 shown may not be the first in the alphabet. Function lists and overviews are also partial for
  files with a function table that reax does not read there: many macOS object files (`.o`), where it
  lists the functions that have a symbol, without sizes, but does not read the unwind table; Go
  programs that are stripped or made for Windows, where Go functions can be missing from the list
  (`inventory.go` has them); and stripped Linux files that keep a compressed symbol table
  (`.gnu_debugdata`). Answers about a file that holds only debug information are often partial too,
  because the program itself is not in it. Two reasons are common on a Mac. Most of macOS's programs hold
  code for two kinds of processor, and a question about symbols, functions or an address is answered for
  the first unless it names one (`arch`). And some programs, such as uv, keep most names only in their
  list of exports.
- **Go programs inside other files:** `inventory.go` lists only those of Go 1.18 and later that name
  their version, and says nothing of the others. A C program with one in writable data is called Go.
- **Very large programs are slow.** For a 127 MB program on a busy machine, storing its symbols took
  81 seconds and listing its strings 34.
- **A running question can't be stopped early,** and other questions wait for it.
- **Some very large results give an error** instead of a shortened answer ("Refused results", below).
- **Wrong answers that are known and stay in 0.1.0.** On ordinary files these are known. In each, the answer
  leaves something out and can still say "complete":
  - stripped Linux programs and libraries: the function list can lack a few start-up functions, almost all of
    them small helpers that the compiler adds by itself. A note says which tables were read;
  - Linux programs with neither a full symbol table nor unwind tables, such as bun: the function list holds only
    a small part of the functions. A note says how much of the code they cover (0.1 % for bun);
  - WebAssembly modules: the symbol list lacks the names of global variables, data segments and so on. A note
    says which kinds of names are left out.

  Some answers about Mac programs leave something out and say so. Every answer of `search.symbols` says that only
  the names that reax stored are found. Some programs, such as uv, have most names only in the list of exports,
  which `inventory.native` shows. A symbol list narrowed to thread-local variables (`kind=tls`) is empty and says
  that those the file names are listed as `object`.

  The other known cases need a file that is damaged, made on purpose or rare. All of them are the first points
  under **Open follow-ups** in `EXECUTION-STATE.md`. Whether they may stay is for the user to say (D-61).
- **Files made to cause trouble.** reax never runs the file and limits what it reads. A file built on
  purpose may still make it slow, or make it stop with an error.
- **Install it only from this repository,** reax and its core package together. The package called
  `reax` on npm (0.0.1, from 2022) is not this project, and the core package's name is free for anyone
  to take.

## First runs on Linux and Windows
- **Missing:** the 0.1.0 runbook is for the Mac. The tests, `doctor`'s included, also run on Linux and
  Windows, but nobody has followed a first run there.
- **Why it matters:** passing tests don't show that a person can install it and connect it.
- **Depends on:** what the Mac first run turns up.
- **Done:** a runbook per system, its path tested in CI, and one real run by the user on each.
- **Known limits:** the Linux sandbox needs kernel 6.7 or later and python3 (`src/errors.ts`). On
  Windows, reax does not restrict who can open the daemon's pipe or token file (D-25).

### SBX-W: running engines on Windows
- **Missing:** outside tools such as LLVM ("engines") run only in a sandbox. Windows has none, so
  reax refuses to run them there.
- **Why it matters:** without it, disassembly will work on Mac and Linux only.
- **Depends on:** a design for a small pinned helper program (Job Object and AppContainer). For any
  visible effect it also depends on COD Part B, because no tool uses an engine today.
- **Rows it completes:** `procedure_assembly`, `read_function_instructions` and `LEAN-C08`, once COD
  Part B lands; `LEAN-C18` if it is built (BREADTH-COVERAGE, SBX-W).
- **Done:** a test program that writes outside its folder, opens a connection or takes too much
  memory is stopped on Windows, and those rows pass there.

## MCP, the connection to the assistant
| Missing | Why it matters | Depends on | Done |
|---|---|---|---|
| **Through the daemon.** `reax mcp` does its work in its own process | Two assistants can't share jobs, limits or a queue | The daemon and scheduler, both built | Two clients share one daemon, and a crash of one leaves the other working |
| **Over HTTP** | Clients that can't start a local program can't use reax | The daemon link | Loopback only, a token always required, wrong or missing tokens refused |
| **Protocol revision 2026-07-28.** reax offers four older versions | A client that drops the older handshake could not connect. Claude Code still accepts it (D-57) | A check against the official client library | That client lists and calls every tool under both revisions |
| **Room for more tools** | The tool list is loaded into conversations, so its size is capped | A choice, below | Every planned tool fits, and a test checks the size |
| **Results over 1 MiB** | The user gets an error instead of a partial answer | `applyBudget`, or paging, below | Every operation returns something useful for a large file |
| **Cancelling** | Cancelling a slow read does nothing until it ends, and other calls wait | Moving reads to worker threads or child processes; the daemon as built blocks in the same way | Any operation stops soon after it is cancelled |

- **Tool list size:** 16,372 of 16,384 bytes with 21 tools, measured 2026-12-25 (the limit is in
  `src/mcp/catalog.ts`). An average tool takes about 780 bytes and 12 are left, so **the next new
  tool does not fit**. The choices are shorter descriptions, fewer tools with an
  `operation` argument, or a larger limit. Settle it before MOB or COD adds tools (D-57 says to
  reopen the question at this point).
- **Refused results:** only lists that page are shortened. `inventory.overview`, `segments`, `notes`,
  `resources`, `macho` and `pe` take no argument but the path. `inventory.model` and `read.entropy`
  page one list, but the metadata and the section list beside it don't page, so no argument helps.
  Checked with made-up files: 20,000 sections, and 4,000 metadata values of 1,000 characters.
- **Cancelling:** a call that is still waiting is dropped. A running one goes on to its end:
  `session.index` checks for a cancellation, but the server can't read one until the work ends, except
  while it waits for another process to finish writing the symbol store.

## Other assistants, the skill and the router
- **Codex and other clients (SET, CSF).** Setup knows only Claude Code. *Why:* users of other
  assistants must configure reax by hand. *Depends on:* for Codex, a decision about TOML files: reax
  has no TOML reader, and one would be a new dependency (D-49). *Done:* setup and uninstall leave the
  rest of the file unchanged, and CI checks the tool list against each client's schema rules.
- **The generated skill (SKL).** A short guide that tells the assistant when to use which tool. *Why:*
  without it, the assistant has only the tool descriptions and seven lines of server instructions, and
  may not pick reax. *Depends on:* the tool shape being settled. *Done:* generated from the operations,
  with each command in it run in CI.
- **leanrea's router (SET).** A table from file type to the first thing to try. It exists as data in
  core and only Assay uses it. *Why:* it saves the assistant wrong first steps. *Depends on:* the
  skill. *Done:* reax offers it, with commands that work on all three systems.

## Parked work
Under D-58 each item gets one re-triage. It lands after one verification pass if no open finding is a
blocker. The patches are in [`../parked/`](../parked/). In a dry run on 2026-12-24 none applied cleanly
to the 0.1.0 code, so each needs merging by hand. The last two verdicts were made while writing this
file, and the re-triage has to confirm them.

| Item and patch | What it adds | Last finding | Blocker? |
|---|---|---|---|
| **COD Part B**, `cod-partB.patch` | Disassembly, the first look at actual code | When LLVM's output is cut, a function that starts inside an instruction is listed from the wrong place, with a false reason | **Yes.** Wrong result |
| **RUN**, `run.patch` | Records what a program does when run | Two safety checks have no test; the code was judged right | No. The tests come first |
| **MOB**, `mob.patch` | Reads Android and iPhone app packages | A very large result is refused instead of shortened | No |
| **applyBudget**, `w3-0a-applybudget.patch` | Shortens results over 1 MiB that can't page | Its notes aren't counted, so a result can pass 1 MiB by about 100 bytes; some that would fit are refused | No. Nothing is wrong or hidden, and the overshoot found was small |
| **ARM64 `.pdata`**, `arm64-pdata.patch` | Functions in Windows ARM64 programs | (a) A function table with no bytes in the file is skipped without a note | **Yes,** as the patch stands: a wrong "complete" |

- **COD Part B** needs the reviewer's proposed fix, a test on cut output, a full review, and a first
  CI run against binutils 2.42. *Done:* its three rows pass on Linux and macOS (then partial until
  SBX-W).
- **RUN** depends on a way for the user to approve a run. Until that exists nobody can use it, even
  after it lands. Its Linux behaviour has never been run. *Done:* no approval, no run; and nothing is
  left running afterwards.
- **MOB** depends on room in the tool list. It would complete two leanrea rows (`LEAN-T08`,
  `LEAN-T17`). *Done:* the third-party cross-check and CI agree, and a huge app gives a partial result.
- **applyBudget** depends on nothing. 0.1.0 already counts the notes; the shortening is what is left.
  *Done:* no result passes 1 MiB, notes included.
- **ARM64 `.pdata`** has to keep 0.1.0's rule that an unread table is named and makes the result
  partial. Finding (b), a missing test, and the advisory (c) are not blockers. *Done:* functions equal
  LLVM's list, and an unreadable table is always reported.

## What the readers still leave out
Left open when 0.1.0 was finished; the details are in `EXECUTION-STATE.md`, **Open follow-ups**.

| Missing | Why it matters | Done |
|---|---|---|
| **More tables with functions:** the compressed symbol table of stripped Linux programs, the unwind tables of macOS and of 32-bit ARM Linux, and Go's own table in the general function list | Stripped programs show fewer functions than they have. reax names the table it did not read and says "partial" | The functions equal an independent tool's |
| **No wrong answer that is known:** the cases in the known limits above, those on ordinary files first | A wrong answer that says "complete" misleads | Each case has a test, and the answer is right or says "partial" |
| **More kinds of file:** static libraries, macOS installer packages, bzip2, xz, GIF, TIFF, fonts and others | reax calls them "unknown" | `identify.file` agrees with the system's `file` |
| **The comparison with independent tools in CI on Linux and Windows.** On the Mac, CI does it for a fixed set of programs | It found faults in ordinary files that no test had shown | A CI step on each system, with a list of the differences that are allowed |

## Parts not built yet
`BREADTH-COVERAGE.md` marks these 21 items NOT_BUILT and names a first step for most. It also lists
SBX-W, above. *Done* for each is a first version with passing tests, except where stated.

**What users would see:**

| Item | What is missing | Why it matters | Depends on |
|---|---|---|---|
| COD, code-level analysis | Disassembly, decompiling, who calls what, comparing versions | Most questions about what a program does need it | Engines; SBX-W for Windows |
| ARC, archives and app bundles | zip, tar, .app, DMG and Electron archives | Most apps arrive packed, and reax can't look inside | The sandbox, for extraction |
| JSE, JavaScript and Electron | Bundles, source maps, Electron settings | Many desktop apps are Electron apps | ARC |
| MOB, managed and mobile | Android, iPhone and .NET | reax has no reader for what is inside: a .NET file reads as a Windows program with the marker `dotnet-clr`, an app package only as its format's name and raw strings, bytes and entropy | The parked patch. JEB is blocked: no licence (REA-C25) |
| OTH, other formats | SQLite, PDF, firmware, network captures and others | For these four, reax shows at most the format's name and raw strings, bytes and entropy | Engines, for some |
| EVD, evidence and unknowns | Saved findings, open questions, proof checks | A finding can't be saved and checked again | Core's store, which exists |
| RUN, runtime and devices | Watching programs, browsers and phones | Some answers appear only when it runs | Approvals. Android devices and Frida are blocked: no test device |
| SKL, generated skill and prompts | See above | See above | Tool shape |

**What keeps it reliable:**

| Item | What is missing | Why it matters |
|---|---|---|
| SNAP, snapshot cache | Reusing earlier results | Repeated questions cost full time |
| POOL, resource pools | Limits based on free memory | Large jobs could exhaust the machine |
| XST, saved run state | Jobs that survive a restart | A restart loses the work |
| FAIL, failure injection | Planned crashes in tests | Recovery is unproven |
| OBS, observability | Logs and counts in `doctor` | Problems are hard to diagnose |
| SEC, security review | 15 notes, none closed ([review-notes.md](../review-notes.md)) | Known questions have no answer |
| RCI, real-engine CI | Nightly runs with real engines | An engine update could break reax unseen |
| CSF, client schema fixtures | Checks per assistant | A client could reject the tool list |
| WFC, workflow tests | rea's and leanrea's tasks from start to end | Rows can pass while a real task fails |
| REL, SBOM, ATT | See "Release" | See "Release" |
| GATE, breadth gate | A check that every item above is started | "All parts exist" would rest on someone's word |

SNAP builds on the program model (PM), POOL on the scheduler and engines, XST on the daemon; FAIL, RCI
and WFC need engines or features to test. GATE comes last. It is done when CI fails while any item is
unbuilt without a recorded reason.

## Weak points
The register holds 244 known weaknesses of rea, leanrea and four other projects, each with the fix
reax plans. 21 are proven fixed. 223 are open: 41 block use, 150 degrade it and 32 are cosmetic
([CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md)). **Open means that reax has not proven it avoids the
weakness; it does not mean that reax has it.**

**Some may already be answered and only need tagged tests.** Judged from the ledger's text on
2026-12-24; each has to be checked before it is tagged:
- **MCP server:** `REA-9D-NEW-2`, `REA-ISS-2512` (tool list size), and among those that degrade
  use `REA-C04-LIMIT` (no output schemas) and `REA-C34-LIMIT` (read and write marked).
- **Sandbox:** `PD-8` (engines get a restricted environment).
- **Setup:** `REA-C40-LIMIT` (shows the change, writes only with `--yes`, keeps a backup).
- **Partly answered, don't tag yet:** `REA-A4.1`, `REA-ISS-723` (unpaged results can still be large),
  `REA-A7.1` (CI has no Node 26), `AB-P13` (daemon files are private, but there is no HTTP, and reax
  has no `SECURITY.md`, only Assay has), `REA-A6.1` and `REA-10-1` (no Windows sandbox).

**What would move the 41 that block use:**

| Work | Rows | Count |
|---|---|---:|
| Generated skill and router | `LEAN-9B-1`, `9B-3`, `A-1`, `A-2`, `A-12`, `C22-LIMIT`, `C25-LIMIT`, `C28-LIMIT`, `C36-LIMIT` | 9 |
| Engines for code, firmware and Android | `REA-C15-LIMIT`, `REA-ISS-3756`, `LEAN-9B-4`, `C26-LIMIT`, `C31-LIMIT`, `C37-LIMIT` | 6 |
| Runtime, with approvals | `REA-A6.1`, `C16-LIMIT`, `C21-LIMIT`, `C26-LIMIT`, `LEAN-C38-LIMIT`, `C39-LIMIT` | 6 |
| Safe defaults and approvals | `OR-4`, `T3-6`, `LEAN-9C-radare2-mcp`, `AB-P13`, `PD-8` | 5 |
| MCP tool list and result size | `REA-9D-NEW-2`, `REA-A4.1`, `REA-ISS-723`, `REA-ISS-2512` | 4 |
| MCP over HTTP | `REA-A6.3`, `REA-C02-LIMIT` | 2 |
| Client schema checks | `REA-A8.4`, `REA-ISS-4620` | 2 |
| Archives, JavaScript | `REA-A1.1`, `REA-9B-1` | 2 |
| One each: Windows, Node versions, benchmark sandbox, stuck jobs, annotations | `REA-10-1`, `REA-A7.1`, `LEAN-9B-2`, `AB-P9`, `T3-4` | 5 |

The 150 that degrade use are spread over missing coverage (27), correctness (18), tests (18), state
(16), installation (14), speed and scale (13) and six smaller groups (44). Many should move with the
parts above. The 32 cosmetic ones can wait. *Done:* each row has a passing test or a reviewed reason
not to do it.

## The benchmark
- **There is no valid live measurement.** The full comparison has never run
  ([PREREG.md](../../bench/PREREG.md)). Two small trial runs in October 2026 tested the harness, and
  the rules say they "count for no hypothesis" ([PREREG-v2-smoke.md](../../bench/PREREG-v2-smoke.md)).
- **Why it matters:** until it runs, nobody can claim that reax makes an assistant more accurate,
  faster or cheaper than rea, leanrea or plain Claude Code.
- **Missing:**
  - the parts that run reax, rea 6.8.0 and leanrea; the harness has only a stand-in;
  - the validity checks A1 to A9, below. None is complete;
  - a task that resumes a session, more adversarial tasks, and larger, more realistic files;
  - 10 of leanrea's 11 benchmark rows, `LEAN-C49` to `C55` and `C57` to `C59`.
- **Depends on:** `reax mcp` and the skill, since the plan tests reax through both. The live run
  also needs the user's accounts and money: 360 runs capped at USD 2 each is at most USD 720.
- **Done:** all runs are published, including those reax loses, under rules fixed beforehand.

**The validity checks A1 to A9.** They come from a plan of 2026-10-27 that is not in the repository,
which held only their names until now ([plan.md](../plan.md) section 15, of the same date, does not
define them). A cell is one run of one task. "Today" was read from the code on 2026-12-24, not run.

| Check | What it requires | Today |
|---|---|---|
| A1 | The tools folder has an absolute path outside the checkout, and every reax call through its command is logged with a code unique to the cell. That log, not exit codes, shows that a cell used reax | Missing. The smoke run puts a relative path on `PATH`, so a cell may not find `reax` at all |
| A2 | Cells run away from the answers: workspaces and the copy of reax they use are outside the checkout; tasks and answer keys are loaded before cells start | Partly: workspaces are outside and tasks load first; the command runs the checkout's own reax |
| A3 | Claude is confined by its own flags, and a probe that tries to get out must be refused | Partly: a tool list and no MCP servers; no probe |
| A4 | Every arm gets a filtered environment: no `*_API_KEY`, cloud credentials or `GITHUB_TOKEN` | Missing: cells get the whole environment |
| A5 | Every cell is checked for contact with the repository, tasks, answer keys or fixture sources. Such a cell is invalid and left out of every mean | Missing |
| A6 | One trial ("canary") cell per backend runs first. On failure: one retry, then stop | Missing |
| A7 | Home paths and user names are removed when results are written, and a scan runs before committing | Missing; git ignores the results |
| A8 | An amendment to the fixed rules states these checks, what each arm is and the pinned client versions, and says that the earlier CLI and hybrid cells did not measure reax | Missing |
| A9 | A runbook with stop conditions: report, don't improvise | Missing; the README has the commands only |

## Release
*Why it matters:* without this, only someone with this repository can install reax, and nobody can
check that a download is genuine. No tag, release or publish happens without the user's word.

| Topic | Now | Decision or work left |
|---|---|---|
| Licence | None; all rights reserved, by the user's decision of 2026-10-31 (plan section 0) | **The user's.** Without a licence, others have no permission to use it |
| Public or private | The repository is public; the npm packages are marked private | **The user's:** npm (under another name: `reax` is taken there), tarballs or neither |
| Version policy | The plan says semantic versions and no breaking change in a patch | Write it down, with what counts as breaking, a changelog and a support period |
| Packaging | reax and core are packed as two tarballs, and a test in CI installs them on Linux, macOS and Windows | One documented way to install and update; publish core or bundle it |
| Signing and attestation | None | A release workflow that records where each file was built, tested as a dry run first |
| Parts list (SBOM) | Assay's CI makes one that includes reax | One for reax itself |

*Depends on:* the licence and public-or-private decisions. *Done:* a dry run produces a package that a
stranger could install and verify.

## Features matched with rea and leanrea
These are two separate numbers and are never added together (D-30). From
[CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md), on 2026-12-24:
- **Covered, passing on every listed platform: 39 of 357.** 28 are rea's and 11 leanrea's.
- **Tested, partial, with a platform missing: 0.** COD Part B would add 3, missing Windows.

Of the other 318, 41 are blocked from outside: 25 need an Android device, 10 need Frida and a test
device, 5 need a JEB licence and 1 needs a signed Windows file. The full list is in
[MISSING-CAPABILITIES.md](MISSING-CAPABILITIES.md). At this level reax is not a replacement for either
tool. *Done:* every row is covered or has a reason the user accepted.

## Suggested next four items: a proposal, for the user to decide
Anything the first run on the Mac turns up comes before all of these.

1. **MOB, with the tool list decision first.** Most of the work exists and no blocker is open. It
   makes a new kind of file readable and forces the choice about tool list size, which every later
   item needs.
2. **COD Part B, fix and land.** Disassembly is the largest gap for a user, and the fix is known. It
   is also the first tool to use the sandbox and an engine.
3. **The benchmark without a live model.** Build A1 to A9 and the runner. The user can then decide on
   a paid run and learn whether reax helps before more is built.
4. **SBX-W.** Once COD Part B is in, it has three rows to complete.

**How this differs from the recorded order:** D-57 puts SBX-W after 0.1.0, and `EXECUTION-STATE.md`
puts it straight after the parked items. This proposal puts the benchmark before it. RUN waits because
nobody could use it without approvals. The generated skill is the runner-up: it moves 9 of the 41
blocking weak points, but it should describe a tool list that has stopped changing.
