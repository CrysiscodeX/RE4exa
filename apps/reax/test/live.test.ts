// The live backends, end to end against stand-ins: a stub llama-server and fake codex and claude
// CLIs that print the event formats the real ones print. The real runs happen on a machine with
// llama.cpp and signed-in CLIs (bench/mac-setup.sh); these tests prove the plumbing, the grading,
// the memory cap, the sign-in and timeout paths and the hybrid's review round.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeArgv } from "../src/bench/backends/claude.ts";
import { type BenchConfig, DEFAULTS } from "../src/bench/backends/config.ts";
import {
  allocatedMiB,
  BENCH_HOME,
  BENCH_OPERATIONS,
  LlamaServer,
  TOOLS as LOCAL_TOOLS,
  SYSTEM_PROMPT,
  searchFile,
} from "../src/bench/backends/local.ts";
import { cellPrompt, REAX_NOTE, reaxHomeFor, runLive, shQuote, toolsDir } from "../src/bench/live.ts";
import { loadTasks } from "../src/bench/run.ts";
import { opArgs } from "../src/cli.ts";
import { OPERATIONS, runOperation } from "../src/ops/registry.ts";
import { closePm } from "../src/pm/db.ts";
import { cmdUnescape, REAX_CMD_HOME, REAX_CMD_RUN } from "./fixtures/reax-cmd.mjs";

const REAX = join(import.meta.dirname, "..");
const FIX = join(import.meta.dirname, "fixtures");
const tasks = loadTasks(join(REAX, "bench", "tasks"));
const one = (id: string) => tasks.filter((t) => t.id === id);

function config(over: Partial<{ port: number; kv: string }> = {}): BenchConfig {
  const c = structuredClone(DEFAULTS);
  c.local.server = [process.execPath, join(FIX, "stub-llama.mjs")];
  c.local.port = over.port ?? 18000 + Math.floor(Math.random() * 2000);
  c.local.model = "stub.gguf";
  c.codex.cmd = [process.execPath, join(FIX, "fake-codex.mjs")];
  c.claude.cmd = [process.execPath, join(FIX, "fake-claude.mjs")];
  c.claude.effortArgs = ["--effort", "medium"];
  c.local.memCapMiB = 4096;
  c.cell.timeoutMs = 60_000;
  return c;
}

async function withServer<T>(cfg: BenchConfig, fn: (s: LlamaServer) => Promise<T>): Promise<T> {
  const s = new LlamaServer(cfg.local);
  await s.start(20_000);
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}

const out = () => mkdtempSync(join(tmpdir(), "reax-live-"));

test("[+RX-1/bench-live] each backend runs standalone and its cell records the model, effort, tokens and grade", async () => {
  const cfg = config();
  const dir = out();
  try {
    const t = one("identify-hello-x86_64-linux-gnu.2.28-s");
    const local = await withServer(cfg, (s) =>
      runLive({
        backend: "local",
        tasks: t,
        reps: 1,
        fixturesBin: join(REAX, "fixtures", "bin"),
        out: join(dir, "local"),
        config: cfg,
        server: s,
      }),
    );
    assert.equal(local[0]!.error, null);
    assert.equal(local[0]!.run.model, "stub-qwen3-4b");
    assert.equal(local[0]!.run.tool_calls, 1);
    assert.deepEqual(local[0]!.run.tokens, { input_uncached: 1000, input_cached: 800, output: 120 });
    assert.ok(local[0]!.grade.hits >= 2, JSON.stringify(local[0]!.grade.detail));
    assert.deepEqual(local[0]!.memory, {
      allocated_mib: 3300,
      peak_rss_mib: local[0]!.memory!.peak_rss_mib,
      cap_mib: 4096,
    });

    const codex = await runLive({
      backend: "codex",
      tasks: t,
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: join(dir, "codex"),
      config: cfg,
    });
    assert.equal(codex[0]!.error, null);
    assert.equal(codex[0]!.run.requested_model, "gpt-6.1-sol");
    assert.equal(codex[0]!.run.effort, '-c model_reasoning_effort="medium"');
    assert.equal(codex[0]!.run.tool_calls, 1, "the fake ran the real reax command through the shim");
    assert.equal(codex[0]!.grade.hits, 1);

    const claude = await runLive({
      backend: "claude",
      tasks: t,
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: join(dir, "claude"),
      config: cfg,
    });
    assert.equal(claude[0]!.run.model, "claude-opus-5-5");
    assert.equal(claude[0]!.run.effort, "--effort medium");
    assert.equal(claude[0]!.run.cost_usd, 0.03);
    assert.ok(readdirSync(join(dir, "claude", "transcripts")).length === 1);
    assert.match(readFileSync(join(dir, "claude", "summary.md"), "utf8"), /\| claude \| 1 \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[-RX-1/bench-live] a signed-out CLI and an over-cap model are reported as errors, not as wrong answers", async () => {
  const dir = out();
  const t = one("identify-hello-x86_64-linux-gnu.2.28-s");
  try {
    process.env.FAKE_SIGNED_OUT = "1";
    const cfg = config();
    const codex = await runLive({
      backend: "codex",
      tasks: t,
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: join(dir, "codex"),
      config: cfg,
    });
    assert.match(codex[0]!.error ?? "", /sign-in needed: run `codex login`/);
    const claude = await runLive({
      backend: "claude",
      tasks: t,
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: join(dir, "claude"),
      config: cfg,
    });
    assert.match(claude[0]!.error ?? "", /sign-in needed/);
    delete process.env.FAKE_SIGNED_OUT;
    process.env.STUB_KV_MIB = "5000.00";
    const big = config();
    const capped = await withServer(big, (s) =>
      runLive({
        backend: "local",
        tasks: tasks.slice(0, 3),
        reps: 1,
        fixturesBin: join(REAX, "fixtures", "bin"),
        out: join(dir, "local"),
        config: big,
        server: s,
      }),
    );
    assert.equal(capped.length, 3, "every cell is listed, run or not");
    assert.match(capped[0]!.error ?? "", /memory cap: llama.cpp allocated 7700 MiB, over the 4096 MiB cap/);
    assert.deepEqual(
      capped.map((c) => c.not_run),
      [true, true, true],
      "over the cap at load, no cell can run: each is listed as not run, none is dropped",
    );
    assert.match(capped[1]!.error ?? "", /^not run: the backend had stopped \(memory cap/);
    const summary = readFileSync(join(dir, "local", "summary.md"), "utf8");
    assert.match(summary, /\| local \| 0 \| 3 \| - \|/, "cells run and not run, per backend; no mean over no cells");
    assert.match(summary, /## Not run/);
    assert.ok(capped.every((c) => c.machine.total_mib > 0 && c.hardware?.ctx === big.local.ctx));
    assert.equal(allocatedMiB("x buffer size =  1.5 MiB\ny buffer size = 2 MiB"), 4);
  } finally {
    delete process.env.FAKE_SIGNED_OUT;
    delete process.env.STUB_KV_MIB;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[+RX-1/bench-hybrid] the hybrid plans with Opus, works locally, reviews with Codex and Opus, revises once, and grades both answers", async () => {
  const cfg = config();
  const dir = out();
  try {
    const cells = await withServer(cfg, (s) =>
      runLive({
        backend: "hybrid",
        tasks: one("identify-hello-x86_64-linux-gnu.2.28-s"),
        reps: 1,
        fixturesBin: join(REAX, "fixtures", "bin"),
        out: dir,
        config: cfg,
        server: s,
      }),
    );
    const c = cells[0]!;
    assert.deepEqual(Object.keys(c.roles ?? {}), ["plan", "worker", "codex_review", "opus_review", "worker_revision"]);
    assert.ok(c.grade_first, "the worker's first answer is graded too");
    assert.equal(c.roles!.plan!.model, "claude-opus-5-5");
    assert.equal(c.roles!.codex_review!.requested_model, "gpt-6.1-sol");
    assert.equal(c.run.cost_usd, 0.01 + 0.02);
    assert.match(readFileSync(join(dir, "summary.md"), "utf8"), /Hybrid: the local worker's first answers averaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[-RX-1/bench-hybrid] Opus planning with no tools gets every tool disallowed; a failed Codex review does not stop the cell", async () => {
  const cfg = config();
  const dir = out();
  const argsFile = join(dir, "args.jsonl");
  try {
    process.env.FAKE_ARGS_FILE = argsFile;
    cfg.codex.cmd = [process.execPath, "-e", "process.exit(3)"];
    const cells = await withServer(cfg, (s) =>
      runLive({
        backend: "hybrid",
        tasks: one("identify-hello-x86_64-linux-gnu.2.28-s"),
        reps: 1,
        fixturesBin: join(REAX, "fixtures", "bin"),
        out: join(dir, "run"),
        config: cfg,
        server: s,
      }),
    );
    assert.match(cells[0]!.error ?? "", /codex_review: codex exited 3 \(the run continued without it\)/);
    assert.ok(cells[0]!.grade, "the cell is still graded");
    const plan = readFileSync(argsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[])[0]!;
    const dis = plan.slice(plan.indexOf("--disallowedTools") + 1);
    for (const tool of ["Bash", "Read", "Write", "Edit", "WebFetch"])
      assert.ok(dis.includes(tool), `${tool} disallowed for the planner`);
    assert.ok(plan.includes("--strict-mcp-config"), "the user's MCP servers are not loaded");
  } finally {
    delete process.env.FAKE_ARGS_FILE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the claude backend finds --effort in the CLI's help when none is configured, and leaves it out when the CLI has none", () => {
  const cfg = config();
  cfg.claude.effortArgs = null;
  const argv = claudeArgv(cfg.claude);
  assert.deepEqual(argv.slice(argv.indexOf("--effort"), argv.indexOf("--effort") + 2), ["--effort", "medium"]);
  process.env.FAKE_NO_EFFORT = "1";
  try {
    const other = config();
    other.claude.effortArgs = null;
    other.claude.cmd = [process.execPath, join(FIX, "fake-claude.mjs"), "--no-effort-variant"];
    assert.ok(!claudeArgv(other.claude).includes("--effort"));
  } finally {
    delete process.env.FAKE_NO_EFFORT;
  }
});

test("agents call reax with key=value arguments that need no quoting in any shell, and the CLI agents are told about reax", () => {
  assert.deepEqual(opArgs(["identify.file", "path=a b.exe", "limit=5", "--format", "json", "flag=true"]), {
    path: "a b.exe",
    limit: 5,
    flag: true,
  });
  assert.deepEqual(opArgs(["x", "--json", '{"path":"p"}', "path=q"]), { path: "q" }, "key=value wins over --json");
  assert.deepEqual(opArgs(["x", 'path="quoted"']), { path: '"quoted"' }, "a JSON string stays the raw text");
  assert.throws(() => opArgs(["x", "nonsense"]), /expected key=value/);
  const t = one("identify-hello-x86_64-linux-gnu.2.28-s")[0]!;
  assert.ok(cellPrompt("codex", t).startsWith(REAX_NOTE) && cellPrompt("claude", t).startsWith(REAX_NOTE));
  assert.ok(!cellPrompt("local", t).includes(REAX_NOTE), "the local model gets reax as its tools instead");
});

test("[+LEAN-C49-LIMIT] a cell that runs out of time is still written, with its transcript and timed_out set", async () => {
  const cfg = config();
  cfg.cell.timeoutMs = 1500;
  const dir = out();
  try {
    process.env.FAKE_SLEEP_MS = "10000";
    const cells = await runLive({
      backend: "claude",
      tasks: one("identify-hello-x86_64-linux-gnu.2.28-s"),
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: dir,
      config: cfg,
    });
    assert.equal(cells.length, 1);
    assert.equal(cells[0]!.timed_out, true);
    assert.equal(cells[0]!.grade.accuracy, 0);
    assert.equal(readFileSync(join(dir, "cells.jsonl"), "utf8").trim().split("\n").length, 1);
  } finally {
    delete process.env.FAKE_SLEEP_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[-LEAN-C49-LIMIT] a cell that finishes in time is not marked timed out", async () => {
  const cfg = config();
  const dir = out();
  try {
    const cells = await runLive({
      backend: "claude",
      tasks: one("identify-hello-x86_64-linux-gnu.2.28-s"),
      reps: 1,
      fixturesBin: join(REAX, "fixtures", "bin"),
      out: dir,
      config: cfg,
    });
    assert.equal(cells[0]!.timed_out, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the backends never open a provider's credential store or token", () => {
  const dir = join(REAX, "src", "bench", "backends");
  for (const f of readdirSync(dir)) {
    const src = readFileSync(join(dir, f), "utf8");
    assert.doesNotMatch(
      src,
      /auth\.json|\.credentials|keychain|security find-generic-password|access_token|refresh_token|OAUTH/i,
      f,
    );
  }
});

const localCell = async (env: Record<string, string>, task = "identify-hello-x86_64-linux-gnu.2.28-s") => {
  const cfg = config();
  const dir = out();
  Object.assign(process.env, env);
  try {
    const cells = await withServer(cfg, (s) =>
      runLive({
        backend: "local",
        tasks: one(task),
        reps: 1,
        fixturesBin: join(REAX, "fixtures", "bin"),
        out: dir,
        config: cfg,
        server: s,
      }),
    );
    return {
      cell: cells[0]!,
      summary: readFileSync(join(dir, "summary.md"), "utf8"),
      transcript: readFileSync(join(dir, cells[0]!.transcript), "utf8"),
    };
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
};

test("[+RX-1/bench-local-answer] the local model is told the output contract and every read operation on a file (no other operation), can search a file, and is asked once to answer when reasoning runs out of tokens", async () => {
  const sys = join(out(), "system.txt");
  const { cell } = await localCell({ STUB_REASON_LIMIT: "once", STUB_SYSTEM_FILE: sys });
  assert.equal(cell.error, null);
  assert.ok(cell.grade.hits >= 2 && !cell.grade.parseError, JSON.stringify(cell.grade));
  assert.deepEqual([cell.run.length_stops, cell.run.nudged], [1, true]);
  const prompt = readFileSync(sys, "utf8");
  assert.match(prompt, /info string is exactly claims/);
  assert.match(prompt, /Do not use json as the info string/);
  for (const op of OPERATIONS)
    assert.equal(prompt.includes(`${op.name}: ${op.summary}`), readsFile(op), `${op.name} (${op.effect})`);
  assert.match(prompt, /search_file finds text inside a file/);
  const b = readFileSync(join(REAX, "fixtures", "bin", "hello-x86_64-linux-gnu.2.28-s"));
  const found = searchFile(b, "ld-linux");
  assert.match(found, /^1 matching strings\n0x[0-9a-f]+: \/lib64\/ld-linux-x86-64\.so\.2$/);
  assert.match(searchFile(b, "clang version \\d+", true), /clang version 20/);
  const utf16 = Buffer.from("\x00\x01W\x00i\x00d\x00e\x00 \x00t\x00e\x00x\x00t\x00\x00\x00", "latin1");
  assert.match(searchFile(utf16, "wide"), /0x2: Wide text/);
});

test("[-RX-1/bench-local-answer] an answer that never comes is an error, not a graded answer; claims under the wrong fence still score 0, with the diagnostic beside it", async () => {
  const never = await localCell({ STUB_REASON_LIMIT: "always" });
  assert.match(never.cell.error ?? "", /^no answer: the turn ran out of tokens while reasoning, twice/);
  assert.equal(never.cell.run.length_stops, 2);
  const json = await localCell({ STUB_FENCE: "json" });
  assert.equal(json.cell.grade.accuracy, 0, "the score stays strict");
  assert.equal(json.cell.grade.parseError, "no claims block");
  assert.ok(json.cell.content_check !== null && json.cell.content_check > 0, String(json.cell.content_check));
  assert.match(
    json.summary,
    /Format, local: 1 cells had no claims block; 1 of them held a JSON claims array under another fence, which would have scored [\d.]+ on average\. Diagnostic only/,
  );
  const b = Buffer.from("nothing to see");
  assert.equal(searchFile(b, "absent"), "0 matching strings");
  assert.match(searchFile(b, "([", true), /^error: invalid regular expression/);
  assert.match(
    searchFile(Buffer.from(Array.from({ length: 300 }, (_, i) => `item${i}\0`).join("")), "item", false, 5),
    /^300 matching strings \(first 5 shown\)/,
  );
});

/** reax_op gives an operation a path and nothing else. */
const readsFile = (o: (typeof OPERATIONS)[number]) =>
  o.effect === "read" && !["rea.tools", "guide.read"].includes(o.name);

test("the local model is offered no write operation: neither in reax_op's enum nor in its system prompt", () => {
  const writes = OPERATIONS.filter((o) => o.effect !== "read").map((o) => o.name);
  assert.ok(writes.includes("session.index"), "there is a write operation to leave out");
  assert.ok(BENCH_OPERATIONS.every((o) => o.effect === "read"));
  const reaxOp = LOCAL_TOOLS.find((t) => t.function.name === "reax_op")!;
  const ops = (reaxOp.function.parameters.properties as { operation: { enum: string[] } }).operation.enum;
  assert.deepEqual(
    ops,
    OPERATIONS.filter(readsFile).map((o) => o.name),
  );
  assert.ok(SYSTEM_PROMPT.includes("\n  - search.symbols: "), "the listing format checked below");
  for (const w of writes) {
    assert.equal(ops.includes(w), false, w);
    // listed as an operation (another operation's summary may mention it by name)
    assert.equal(SYSTEM_PROMPT.includes(`\n  - ${w}: `), false, w);
  }
});

test("a write operation the local model asks for is refused by reax_op, and the bench home is never created", async () => {
  const { transcript } = await localCell({ STUB_OPERATION: "session.index" });
  assert.match(transcript, /\[tool reax_op\] error: session\.index is not one of reax_op's operations/);
  assert.equal(existsSync(BENCH_HOME), false, "the bench run's reax home was not created");
});

test("reax_op gives the local model an operation's limitations inside the untrusted envelope, and only reax's words after it", async () => {
  const { transcript } = await localCell({ STUB_OPERATION: "inventory.native" });
  const said =
    /\[tool reax_op\] <untrusted-content [^>\n]+>\nlimitations:\n- [\s\S]*?\n<\/untrusted-content [^>\n]+>\n([^\n]*)/;
  assert.equal(said.exec(transcript)?.[1], "coverage: complete", transcript);
});

test("search.symbols in a bench run reads the run's own (empty) home, not REAX_HOME, and creates nothing", async () => {
  // REAX_HOME holds an index of the task's file: a run that used it would find the symbols
  const home = mkdtempSync(join(tmpdir(), "reax-home-"));
  const saved = process.env.REAX_HOME;
  try {
    await runOperation(
      "session.index",
      { path: "hello-x86_64-linux-gnu.2.28-s" },
      { workspace: join(REAX, "fixtures", "bin"), home },
    );
    process.env.REAX_HOME = home;
    const { transcript } = await localCell({ STUB_OPERATION: "search.symbols" });
    assert.match(transcript, /\[tool reax_op\] error: This target has not been indexed in the program model/);
    assert.equal(existsSync(BENCH_HOME), false, "the bench run's reax home was not created");
  } finally {
    if (saved === undefined) delete process.env.REAX_HOME;
    else process.env.REAX_HOME = saved;
    closePm(home);
    rmSync(home, { recursive: true, force: true });
  }
});

test("the CLI agents' reax shims set REAX_HOME to a directory under the run's output, so their reax never writes the developer's home", () => {
  const root = mkdtempSync(join(tmpdir(), "reax-bench-out-"));
  const saved = process.env.REAX_HOME;
  const elsewhere = mkdtempSync(join(tmpdir(), "reax-home-elsewhere-"));
  try {
    const dir = toolsDir(root);
    const home = reaxHomeFor(root);
    assert.equal(home, join(root, ".reax-home"));
    const sh = readFileSync(join(dir, "reax"), "utf8");
    const fwd = (p: string) => (process.platform === "win32" ? p.replaceAll("\\", "/") : p);
    assert.ok(sh.includes(`\nREAX_HOME=${shQuote(fwd(home))} exec `), sh);
    const cmd = readFileSync(join(dir, "reax.cmd"), "utf8");
    assert.ok(cmd.startsWith("@setlocal DisableDelayedExpansion\r\n"), cmd);
    // the fake CLI agents run reax.cmd on Windows by these two patterns; check them everywhere
    const run = cmd.match(REAX_CMD_RUN);
    assert.ok(run, `reax.cmd has a run line the fake agents can read: ${cmd}`);
    assert.equal(cmdUnescape(run[1] ?? ""), process.execPath);
    assert.equal(cmdUnescape(run[2] ?? ""), join(REAX, "bin", "reax.mjs"));
    const set = cmd.match(REAX_CMD_HOME)?.[1];
    assert.equal(set && cmdUnescape(set), home, `reax.cmd sets REAX_HOME the fake agents can read: ${cmd}`);
    if (process.platform !== "win32") {
      // the shim's REAX_HOME wins over the caller's: a write lands under the run's output
      process.env.REAX_HOME = elsewhere;
      const r = spawnSync(
        "/bin/sh",
        [
          join(dir, "reax"),
          "op",
          "session.index",
          "path=hello-x86_64-macos-s",
          "--workspace",
          join(REAX, "fixtures", "bin"),
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(home, "pm.db")), "pm.db is under the run's output");
      assert.deepEqual(readdirSync(elsewhere), [], "the caller's REAX_HOME was not used");
    }
  } finally {
    if (saved === undefined) delete process.env.REAX_HOME;
    else process.env.REAX_HOME = saved;
    rmSync(root, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

/** Every `%` in a reax.cmd value is doubled: with the pairs removed, no `%` is left. */
const allPercentDoubled = (v: string) => !v.replaceAll("%%", "").includes("%");
const SPECIAL = "sp 'q' $HOME `touch PWNED1` $(touch PWNED2) %CD% %% !PATH! ^& (x);=,";

test("[+RX-1/bench-live] a run directory full of shell-special characters reaches reax as it is, through sh and cmd.exe alike", () => {
  const root = mkdtempSync(join(tmpdir(), "reax-bench-out-"));
  const cwd = mkdtempSync(join(tmpdir(), "reax-bench-cwd-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "reax-home-elsewhere-"));
  try {
    // on POSIX a backslash is a file-name byte, not a separator
    const runRoot = join(root, SPECIAL + (process.platform === "win32" ? "" : " \\b"));
    const home = join(runRoot, ".reax-home");
    const dir = toolsDir(runRoot);
    // content, on every platform
    const cmd = readFileSync(join(dir, "reax.cmd"), "utf8");
    assert.equal(cmd.split("\r\n")[0], "@setlocal DisableDelayedExpansion");
    const set = cmd.match(REAX_CMD_HOME)?.[1];
    const run = cmd.match(REAX_CMD_RUN);
    assert.ok(set !== undefined && run, cmd);
    assert.equal(cmdUnescape(set), home);
    assert.equal(cmdUnescape(run[1] ?? ""), process.execPath);
    assert.equal(cmdUnescape(run[2] ?? ""), join(REAX, "bin", "reax.mjs"));
    for (const v of [set, run[1] ?? "", run[2] ?? ""]) assert.ok(allPercentDoubled(v), `every % doubled in ${v}`);
    let r: ReturnType<typeof spawnSync>;
    const argv = ["op", "session.index", "path=hello-x86_64-macos-s", "--workspace", join(REAX, "fixtures", "bin")];
    const env = { ...process.env, REAX_HOME: elsewhere };
    if (process.platform === "win32") {
      // the special characters are in the cwd and in the file, never on the command line
      r = spawnSync("cmd.exe", ["/d", "/v:on", "/c", "reax.cmd", ...argv], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
    } else {
      for (const s of [`a'b"c$d\`e\\f\ng $(x) *`, "'", "''", "\\'"]) {
        const p = spawnSync("/bin/sh", ["-c", `printf %s ${shQuote(s)}`], { encoding: "utf8", cwd });
        assert.equal(p.stdout, s, `sh round-trips ${JSON.stringify(s)}`);
      }
      r = spawnSync("/bin/sh", [join(dir, "reax"), ...argv], { cwd, env, encoding: "utf8", timeout: 60_000 });
    }
    assert.equal(r.status, 0, String(r.stderr));
    assert.ok(existsSync(join(home, "pm.db")), "pm.db is at exactly join(run directory, .reax-home)");
    assert.deepEqual(readdirSync(elsewhere), [], "the caller's REAX_HOME was not used");
    for (const d of [cwd, root, runRoot, dir])
      assert.deepEqual(
        readdirSync(d).filter((f) => f.startsWith("PWNED")),
        [],
        `no command ran from the directory name (${d})`,
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("[-RX-1/bench-live] a run directory reax.cmd cannot carry (a double quote, a newline) is refused before anything is created", () => {
  const tmp = mkdtempSync(join(tmpdir(), "reax-bench-out-"));
  try {
    for (const [name, shown] of [
      ['a"b', '`"`'],
      ["a\nb", "a line feed \\(LF\\)"],
    ] as const) {
      const root = join(tmp, name);
      assert.throws(
        () => toolsDir(root),
        new RegExp(
          `^Error: the bench run directory contains ${shown}, which reax\\.cmd cannot carry; choose another --out$`,
        ),
      );
      assert.equal(existsSync(root), false, `nothing was created for ${JSON.stringify(name)}`);
    }
    // positive control: a plain root still gets both shims
    const dir = toolsDir(join(tmp, "plain"));
    assert.ok(existsSync(join(dir, "reax")) && existsSync(join(dir, "reax.cmd")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
