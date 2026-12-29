# reax

reax reads programs and other binary files for reverse engineering, from the command line or as an MCP
server for Claude Code. It is in development, and brings rea and leanrea together with readers of its
own. Those readers report, without running the file:

- what a file is, and its strings, bytes and entropy;
- for ELF, PE, Mach-O and WebAssembly: architectures, linked libraries, exports, imports, symbols,
  functions and segments;
- what is particular to a format: Mach-O load commands and code signatures, PE mitigations and
  resources, ELF notes, Go and Rust build information, GGUF and safetensors model headers.

Every result says whether it is complete or partial. reax's own readers do not disassemble, decompile or
debug; for that it runs rea (see "Tools from other projects").
[`docs/operations.md`](docs/operations.md) lists every operation.

**Start here:** [`docs/FIRST-RUN-MAC.md`](docs/FIRST-RUN-MAC.md) goes from nothing to Claude Code
answering a question with reax on a Mac. In short, with Node 24.15 or newer, from the repository root:

```bash
npm ci
node apps/reax/bin/reax.mjs doctor
node apps/reax/bin/reax.mjs --help
```

`doctor` says whether reax works on this machine.

## What is in this directory

| Part | What it is |
|---|---|
| `docs/ledger/limitations/*.jsonl` | The limitation register: every known weakness of rea (112 rows), leanrea (83) and the donor projects whose code or lessons reax takes, pi-durable, absurd, Orca and T3 Code (49). Seeded mechanically from [`docs/profiles`](../../docs/profiles). |
| `docs/ledger/parity/*.jsonl` | The parity ledger: rea's 46 capability families, its 229 tool names and 6 prompts at 6.8.0 (the version reax now runs, 7.2.0, has 288), leanrea's capabilities and traps, and reax's own infrastructure rows. |
| `docs/ledger/phase-map.json` | Which phase's gate each family or tool falls in. Reviewable data. |
| `docs/ledger/sources/rea-6.8.0-tools.json` | rea's public tool names and annotation hints, captured over MCP `tools/list`. No descriptions, schemas or code. |
| `scripts/seed-register.ts` | Re-seeds the ledger from the profiles. Keeps triage, marks vanished rows orphaned. |
| `scripts/parity-check.ts` | Computes each row's status from the JUnit reports of every CI lane. |
| `fixtures/` | The fixture corpus: C and C++ sources written for reax, built with zig 0.15.2 (pinned by wheel hash) for ELF, PE, Mach-O (thin and universal) and WebAssembly; 17 fixtures, 732 KB, digests in `manifest.json`. `scripts/fixtures.ts --check` rebuilds them byte-identical (CI lane `linux-fixtures`). `fixtures/extra/` has more files, made with other tools and pinned by digest. |
| `bench/` | Benchmark: `make-tasks.ts` writes 30 tasks whose oracle comes from LLVM's tools; `src/bench/grade.ts` grades every arm's claims block the same way; `run.ts` runs cells (fake arm only so far); `PREREG.md` fixes the rules before any live run. |
| `docs/engine-research.md` | Open replacements for the engines rea uses, per operation and target class, with versions, licences and gaps (desk research). |
| `docs/plan.md` | The plan, with §14: the changes the register's triage found. |
| `docs/decisions/` | Decisions that deviate from or refine the plan. |
| `docs/review-notes.md` | Security items recorded for review. |

## Live runs (Linux, macOS, Windows)

The live backends run on your own machine, under your own sign-ins. They are a local model through
llama.cpp, Codex CLI, Claude Code CLI, and a hybrid of the three. reax never reads or copies a
credential.

**What you need:**
- Node 24.15 or newer
- git
- on Windows, Git for Windows (Claude Code's Bash tool needs it)

**1. Get the code.** In a terminal (PowerShell on Windows):

```bash
git clone https://github.com/CrysiscodeX/RE4exa
cd RE4exa
git checkout claude/admiring-volta-uc87nj
npm ci
```

**2. Set up and sign in.** These commands work from the repository root:

```bash
npm run bench:setup -- --model ~/Models/Qwen3.5-9B-Q4_K_M --mem-cap-mib 12288
                                       # detects the GPU, installs llama.cpp's build for it, pins your
                                       # model by sha256, fits the context under the 12 GB cap
npm install -g @openai/codex @anthropic-ai/claude-code   # if not installed
codex login                            # your ChatGPT account
claude                                 # then /login with your Claude account, then /exit
npm run bench:doctor -- --live         # checks everything, sends one short request per CLI
npm run bench:smoke                    # 5 tasks on local, codex, claude and hybrid
```

**How `bench:setup` chooses the build.** It installs llama.cpp's own release build at tag
`b11923`. It picks the build from the hardware it finds:

| Machine | Builds tried, in order |
|---|---|
| Apple Silicon or Intel Mac | Metal, then CPU |
| NVIDIA | CUDA (the newest build the driver supports), then Vulkan, then CPU |
| AMD Radeon | ROCm (on Windows, or on Linux with ROCm installed), then Vulkan, then CPU |
| Intel GPU | Vulkan, then CPU |
| Snapdragon (Windows on Arm) | Adreno OpenCL, then Vulkan, then CPU |
| anything else | Vulkan if a loader is installed, then CPU |

**Checks during setup:**
- Each build must find its device (`llama-server --list-devices`).
- Each build must load the model, or the next build is tried.
- The context size is then fitted to the memory cap by measurement (12 GB unless `--mem-cap-mib`
  says otherwise). Setup fills each candidate
  context (16384 down to 6144 tokens) to about 90% and keeps the largest whose peak resident
  memory stays under the cap minus 5%.
- Every download is checked against its publisher's sha256.

**Options:**
- `--dry-run` shows the plan without downloading.
- `--backend <id>` forces a build. SYCL, and backends llama.cpp offers beyond these, are reachable
  this way but are untested.
- `--server <path>` uses a llama-server you built yourself.
- `--model <file or folder>` uses a model you already have; nothing is downloaded. In a folder,
  vision projector files (`mmproj-*`) are skipped and a split model's first shard is used.
  Without it, setup downloads Qwen3-4B-Instruct-2507 Q4_K_M.
- `--mem-cap-mib <n>` sets the local model's memory cap. The default is 12288 for the current
  test runs.

**Shutdown.** Every model server is closed when it is done: SIGTERM, then SIGKILL after 5 s,
with the exit and the freed port confirmed. This also happens on Ctrl-C. `bench:doctor` lists
any llama-server still running.

Behind a proxy, set `NODE_USE_ENV_PROXY=1`.

**Results.** They land in `bench/results/smoke-<date>-<os>/`. Git ignores them, because they
contain details of your machine (paths, `PATH`, folder names). This repository is public, so keep
results private. Mac and Windows results are reported separately. The rules are in
[`bench/PREREG-v2-smoke.md`](bench/PREREG-v2-smoke.md).

## Tools from other projects

reax can use all of [rea](https://github.com/morluto/rea)'s tools (MIT; installed by `npm install` as an optional
dependency, run as its own process), the [Kuna](https://github.com/Noelo-Lab/kuna) decompiler (Apache-2.0) and
[leanrea](https://github.com/aicodeking/leanrea)'s guide (MIT).
rea needs Node 24.22.1 or newer in the 24 line, or 26.12.1 or newer: on another version npm leaves it out without
saying so, and the rest of reax works.

```sh
reax engine install kuna                       # once: downloads the decompiler, checked by its SHA-256 (Linux and Mac)
reax engine install wabt                       # the same for WebAssembly
reax engine install jadx                       # the same for the code of Android apps; needs a JDK 17 or newer
reax engine install apktool                    # the same for their texts and manifest; needs Java 8 or newer
reax engine install yara                       # the same for scanning files with your own YARA rules
reax engine install wakaru                     # the same for packed JavaScript (Linux, Intel or AMD)
reax engine list                               # what is installed, and which of rea's tools can run on this machine
reax op rea.tools query=decompile              # find a tool
reax op rea.tools name=procedure_pseudo_code   # its arguments
reax op rea.call tool=procedure_pseudo_code open=./program 'arguments={"procedure":"main"}'
reax op guide.read                             # leanrea: the fastest command for each kind of file
```

On a Mac, Kuna also needs Apple's command line tools (`xcode-select --install`): rea builds a small helper with them.
`reax engine install kuna` has it built, which can take a minute or two; after an update of macOS or of those tools
the next `rea.call` does it again.

For network captures and firmware, rea uses programs you install yourself; `reax engine list` says which tools wait for
what. Tried on Linux: TShark 4.2.2 (Ubuntu's package `tshark`, found on the PATH), Unblob
(`pipx install unblob==26.6.4`, then set `REA_UNBLOB_COMMAND` to its full path; each kind of file system also needs its
own unpacker) and Binwalk (`cargo install --locked binwalk@3.1.0`, then `REA_BINWALK_COMMAND`). rea runs Unblob and
Binwalk only on Linux.

`rea.call` works outside reax's sandbox, and some of rea's tools run programs, reach devices or the network, or
change files. reax passes on rea's answers without checking them. What is merged and what comes next:
[MERGE-PLAN.md](docs/implementation/MERGE-PLAN.md).

## Daemon (ADR 0007; first slice)

`reax serve` runs the daemon in the foreground for the home in `REAX_HOME` (or `<home>/.reax`);
`reax daemon start` runs it detached and waits until it answers; `reax daemon ping`, `status` and
`shutdown` talk to it. There is one daemon per home. It listens on a Unix socket (a named pipe on
Windows), or with `--tcp` on 127.0.0.1 or ::1 only, and every connection must present the token
from `<home>/run/daemon.token`, which is new on each start and readable only by you (on Windows it
inherits the home's ACL: see the ADR). A daemon that crashed leaves a stale lock; the next start
recovers it and says so. Sessions come in a later slice.

### Jobs (ADR 0008)

`reax daemon run <operation> key=value ... [--workspace dir] [--timeout-ms N]` runs a registered
operation as a job through the daemon and prints it as `reax op` does; Ctrl-C asks for it to be
cancelled. `reax daemon jobs` lists the jobs and `reax daemon cancel <job>` cancels one. The daemon
runs at most 4 jobs at once (one slot kept for cheap work, one deep job and one write job at a time),
takes connections in turn, and refuses more than 16 jobs per connection or 64 waiting jobs with the
retryable `job_queue_full`. Each job has a deadline from its start (`job_timeout`), and a cancelled
engine run's processes are killed. Reading and indexing a file can't be interrupted yet: the daemon
answers nothing else until that job ends, so a cancellation or a deadline that comes meanwhile has no
effect. The job ends as succeeded and an index is stored, although Ctrl-C makes the client print
`job_cancelled` at once.

## Status rules (ADR 0001)

A row is covered only when tests tagged `[+KEY]` and `[-KEY]` both passed on every platform the row
names, in one CI run. Skipped tests count as not run; a failing tagged test makes the row
regressed; a tag that names no row fails the check. Status is never committed.

Not done yet:
- the limitation rows are triaged (phase, fix, severity, kind) as a draft: written by an agent from
  the plan and profiles, spot-checked on 19 rows, not yet reviewed by a person. Eight wont
  candidates stay gated until a person decides. The plan changes the triage found are in
  [`docs/plan.md`](docs/plan.md) §14;
- live benchmark arms: the local, codex, claude and hybrid backends exist and are tested against
  stand-ins. Two small trial runs on a Mac tested the harness; they count for no hypothesis
  ([`bench/PREREG-v2-smoke.md`](bench/PREREG-v2-smoke.md)). The registered comparison has not run. The
  rea and leanrea arms are not implemented, so leanrea's comparison rows stay open.

## Commands (Node 24.15+, from a checkout after `npm ci` at the repository root)

```bash
npm run seed            # refresh docs/ledger from docs/profiles
npm run seed:check      # fail when the committed ledger differs from a fresh seed
npm test                # unit tests
npm run test:lane       # tests, writing reports/<platform>.xml
npm run parity -- --gate-phase 0 --gate-kind reax-infra
```

Licence: none; all rights reserved by the owner. Third-party credits: [THIRD_PARTY_NOTICES](../../THIRD_PARTY_NOTICES).
