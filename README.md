# RE4exa
Umbrella brand for a family of reverse-engineering and autonomous-analysis tools under the RE4exa ecosystem.

RE4exa is independent and is not affiliated with REA or the other projects studied here (see [NOTICE](research/rea-self-analysis/NOTICE.md)).

| Path | Contents |
|---|---|
| [`research/rea-self-analysis/`](research/rea-self-analysis) | REA run against its own published package: techniques, measured gaps, lens experiments with nine related repositories |
| [`research/dissection/`](research/dissection) | Ten repositories dissected into one knowledge graph; the merged product design and its first-principles evaluation |
| [`tools/rex/`](tools/rex) | The merged product: evidence-first investigation CLI + MCP server for agents |
| [`tools/dissect/`](tools/dissect) | Repositories as a queryable knowledge graph (CLI + MCP) |
| [`prototypes/rea-durable-evidence/`](prototypes/rea-durable-evidence) | REA tool calls as Absurd durable steps, so Evidence survives crashes |
| [`standard/`](standard) | RQS-2030, a quality standard for software that people and AI agents rely on, aimed at 2030-35: 62 criteria in 13 dimensions, red lines, gap and opportunity lenses, re-engineering actions ([read it](standard/RQS-2030.md)) |
| [`tools/rqs/`](tools/rqs) | Evidence-first reviews against RQS-2030: probes, suggested levels, scoring, reports, comparisons (CLI + MCP) |
| [`research/rqs-review/`](research/rqs-review) | RQS-2030 applied to the fourteen repositories and RE4exa: scores, 148 gaps, 85 opportunities, a foundation blueprint, reviewer agreement |
| [`docs/merger/`](docs/merger) | Brainstorm on merging leanrea, rea, pi durable and absurd: anatomy, ideas, two debate rounds, gap register, four candidate concepts and an options brief for the owner |
| [`apps/assay/`](apps/assay) | **Assay**, the product built from the merger: a local agent workbench (Orca-like UI, sub-agents, your own signed-in Claude/Codex/ACP accounts, chat) where every claim is re-run against model-free evidence; durable cases, approvals, exports; measured benchmark |
| [`packages/core/`](packages/core) | **@re4exa/core**, the shared engine under Assay and reax: durable SQLite kernel, evidence records, model-free probes, verifier, policy (npm workspace; Node 24.15+) |
| [`apps/reax/`](apps/reax) | **reax** (in development): brings rea and leanrea together with readers of its own. It reads ELF, PE, Mach-O and WebAssembly programs and other binary files, and runs rea's tools for the rest, from the command line or as an MCP server for Claude Code ([first run on a Mac](apps/reax/docs/FIRST-RUN-MAC.md)). A parity ledger seeded from `docs/profiles` and a CI gate compute what counts as done |
| [`skills/`](skills) | Agent skills for rex, dissect and rqs |

RE4exa has no licence, by the owner's decision: all rights are reserved, and others need the
owner's permission to reuse the code. The credits that copied third-party code requires are in
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
