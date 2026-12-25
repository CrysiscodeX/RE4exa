// docs/FIRST-RUN-MAC.md, run as written: the page's own bash blocks, in order, in a fresh clone with
// a temporary home (REAX_FIRST_RUN=1; needs the network for npm ci). reax's answers, taken from the
// server the page registers, are compared with Apple's lipo, otool, codesign and nm. On Linux the
// steps that need those tools are left out. No model is run: the `claude mcp` steps run when claude
// is on PATH, against the temporary home, and starting a session is the one step never run.
//   REAX_FIRST_RUN_REPO=<repository>  clone the HEAD of another repository instead of this one
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, type TestContext, test } from "node:test";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import { cleanEnv } from "../scripts/install-rehearsal.ts";
// on load it points HOME, USERPROFILE and REAX_HOME of this process at a temporary directory
import { REAX } from "./set-helpers.ts";

// a Windows checkout may have CRLF line endings
const PAGE = readFileSync(join(REAX, "docs", "FIRST-RUN-MAC.md"), "utf8").replaceAll("\r\n", "\n");
const MAC = process.platform === "darwin";
const POSIX = process.platform !== "win32";
const STEP_MS = 8 * 60_000;
const TEST_MS = 14 * 60_000;

interface Block {
  step: string;
  yours: boolean;
  code: string;
  /** The page's expected output; "" when it shows none. */
  expected: string;
}

/** "run": the test runs it. "mac": it needs Apple's tools. "yours": it uses the reader's Claude Code. */
const STEPS: Record<string, "run" | "mac" | "yours"> = {
  tools: "run",
  "claude-version": "yours",
  clone: "run",
  update: "run",
  install: "run",
  doctor: "run",
  practice: "run",
  register: "yours",
  session: "yours",
  "check-links": "mac",
  "check-signature": "mac",
  "check-fsevents": "mac",
  connected: "yours",
  undo: "yours",
};

/** The page's bash blocks, each with its step. Throws on a block this test does not know. */
function blocksOf(page: string): Block[] {
  const out: Block[] = [];
  const lines = page.split("\n");
  let mark = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/^\s*(```|~~~)/.test(line)) {
      if (line.trim()) mark = line;
      continue;
    }
    const end = lines.indexOf("```", i + 1);
    assert.ok(end > 0, `line ${i + 1}: the block does not end`);
    const body = lines.slice(i + 1, end).join("\n");
    if (line === "```text") {
      assert.ok(mark === "```bash" && out.length, `line ${i + 1}: expected output without a command`);
      out.at(-1)!.expected = body;
      mark = "";
    } else {
      assert.equal(line, "```bash", `line ${i + 1}: a block is bash or text`);
      const m = /^<!-- test: ([a-z-]+)(, by you)? -->$/.exec(mark);
      assert.ok(m, `line ${i + 1}: the command has no test comment above it`);
      const [, step = "", by] = m;
      assert.ok(Object.hasOwn(STEPS, step), `line ${i + 1}: unknown step ${step}`);
      assert.equal(by !== undefined, STEPS[step] === "yours", `line ${i + 1}: "by you" is wrong for ${step}`);
      // an interactive zsh runs a pasted "#" as a command
      assert.doesNotMatch(body, /(^|\s)#/m, `line ${i + 1}: a comment inside a command`);
      // pasted lines go on after a cd that failed, in whatever folder the reader was in
      assert.doesNotMatch(body, /^cd .*(?<!&&)$/m, `line ${i + 1}: a cd that the next line does not depend on`);
      out.push({ step, yours: by !== undefined, code: body, expected: "" });
      mark = line;
    }
    i = end;
  }
  assert.deepEqual(
    out.map((b) => b.step),
    Object.keys(STEPS),
    "the page has every step once, in order",
  );
  return out;
}

/** The first expected line that is not in the output, in order; null when all are. "..." is any text. */
function missing(expected: string, actual: string): string | null {
  const have = actual.split("\n").map((l) => l.trim());
  let at = 0;
  for (const want of expected.split("\n").filter((l) => l.trim())) {
    const parts = want.trim().split("...");
    const re = new RegExp(`^${parts.map((p) => p.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join(".*")}$`);
    const found = have.findIndex((l, i) => i >= at && re.test(l));
    if (found < 0) return want;
    at = found + 1;
  }
  return null;
}

async function exec(argv: string[], cwd: string, env: NodeJS.ProcessEnv, input = ""): Promise<string> {
  const r = await runProcess({
    program: argv[0]!,
    args: argv.slice(1),
    cwd,
    env,
    input,
    timeoutMs: STEP_MS,
    maxOutputBytes: 1 << 26,
    detached: true,
    terminationBarrier: true,
  });
  const how = r.timedOut ? "timed out" : `exit ${r.code ?? r.signal}`;
  assert.ok(r.code === 0 && !r.timedOut, `${argv.at(-1)}\n${how}\n${r.stdout}\n${r.stderr}`);
  return `${r.stdout}\n${r.stderr}`;
}

/** Run commands as pasting them does, in the Mac's shell (bash elsewhere): a line that fails does not
 * stop the next one. Fails when the last command does. */
function shell(code: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return exec([MAC ? "/bin/zsh" : "/bin/bash", "-c", code], cwd, env);
}

async function runBlock(b: Block, home: string, env: NodeJS.ProcessEnv): Promise<string> {
  // one stream, as in Terminal: codesign writes to stderr
  const out = await shell(`exec 2>&1\n${b.code}`, home, env);
  assert.doesNotMatch(out, /^(fatal:|error:|npm error)/m, `${b.step}: the page says to stop at this output`);
  // doctor names the system's sandbox
  const expected = MAC ? b.expected : b.expected.replace("sandbox-exec", "landlock");
  assert.equal(missing(expected, out), null, `${b.step}: the page shows a line that is not in:\n${out}`);
  return out;
}

const homes: string[] = [];
after(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function tempEnv(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "reax-first-run-"));
  homes.push(home);
  const env = cleanEnv(home);
  // no session, account or configuration of the person running the test
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC|CCR_|XDG_|GIT_)/i.test(k)) delete env[k];
  const author = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid" };
  const committer = { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  Object.assign(env, author, committer, { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  // npm run sets this: the packages the checkout's own npm ci fetched are not fetched again
  if (process.env.npm_config_cache) env.npm_config_cache = process.env.npm_config_cache;
  // behind a proxy with its own certificate, npm needs it
  if (process.env.NODE_EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
  // without a terminal type, Claude Code prints other marks
  env.TERM = "xterm-256color";
  return { home, env };
}

// biome-ignore lint/suspicious/noExplicitAny: results are read as plain JSON
type Any = any;

/** The data of each tool call, from one session with the server, run in the practice folder. */
async function ask(argv: string[], cwd: string, env: NodeJS.ProcessEnv, calls: [string, string][]): Promise<Any[]> {
  const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "first-run", version: "1" } };
  const msgs = [
    { id: 0, method: "initialize", params },
    { method: "notifications/initialized" },
    ...calls.map(([name, path], i) => ({ id: i + 1, method: "tools/call", params: { name, arguments: { path } } })),
  ];
  const out = await exec(argv, cwd, env, msgs.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""));
  const replies = out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Any);
  return calls.map((_, i) => {
    const r = replies.find((x) => x.id === i + 1)?.result;
    assert.ok(r && !r.isError, JSON.stringify(r));
    const m = /^<untrusted-content [^>]*>\n(.*)\n<\/untrusted-content/s.exec(r.content[0].text);
    assert.ok(m, r.content[0].text.slice(0, 500));
    return JSON.parse(m[1]!).data;
  });
}

const all = (s: string, re: RegExp) => [...new Set([...s.matchAll(re)].map((m) => m[1]!))].sort();
const sorted = (a: string[]) => [...new Set(a)].sort();
/** reax writes arm64 as aarch64; arm64e keeps its name */
const arch = (a: string) => (a === "arm64" ? "aarch64" : a);
const version = (v: string) => v.replace(/(\.0)+$/, "");

test("[+RX-FIRSTRUN/runbook] every step of FIRST-RUN-MAC.md works in a fresh clone, and reax's answers are those of lipo, otool, codesign and nm", {
  timeout: TEST_MS,
  skip: process.env.REAX_FIRST_RUN !== "1" || !POSIX ? "set REAX_FIRST_RUN=1, on macOS or Linux" : false,
}, async (t: TestContext) => {
  const blocks = new Map(blocksOf(PAGE).map((b) => [b.step, b]));
  const { home, env } = tempEnv();
  const git = async (cwd: string, ...args: string[]) => (await exec(["git", ...args], cwd, env)).trim();
  const out: Record<string, string> = {};
  const run = async (step: string) => {
    const start = Date.now();
    out[step] = await runBlock(blocks.get(step)!, home, env);
    t.diagnostic(`${step}: ${((Date.now() - start) / 1000).toFixed(1)} s`);
  };
  const repo = join(home, "RE4exa");
  const practice = join(home, "reax-practice");
  const claude = (env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, "claude")));
  if (!claude) t.diagnostic("claude is not on PATH: the `claude` commands of the page were not run");

  await run("tools");
  if (claude) await run("claude-version");

  // GitHub's place is taken by a repository holding this one's HEAD (a CI checkout is shallow)
  const clone = /-b (\S+) (https:\S+)/.exec(blocks.get("clone")!.code);
  assert.ok(clone);
  const [, branch = "", url = ""] = clone;
  const origin = join(home, "origin.git");
  const source = realpathSync(process.env.REAX_FIRST_RUN_REPO || join(REAX, "..", ".."));
  await git(home, "init", "-q", "--bare", origin);
  await git(origin, "fetch", "-q", "--depth", "1", `file://${source}`, `HEAD:refs/heads/${branch}`);
  await git(home, "config", "--global", `url.file://${origin}.insteadOf`, url);
  await run("clone");
  assert.equal(await git(repo, "rev-parse", "HEAD"), await git(origin, "rev-parse", branch));

  // an older checkout: a stash, an uncommitted change to a file that the update changes too, a new file
  const log = "apps/reax/docs/implementation/DECISION-LOG.md";
  const other = join(home, "other");
  await git(home, "clone", "-q", "-b", branch, url, other);
  writeFileSync(join(other, log), "newer\n");
  await git(other, "commit", "-q", "-a", "-m", "newer");
  await git(other, "push", "-q", "origin", branch);
  writeFileSync(join(repo, "README.md"), "older\n");
  await git(repo, "stash", "push", "-q", "-m", "older");
  const older = await git(repo, "rev-parse", "stash@{0}");
  writeFileSync(join(repo, log), "mine\n");
  writeFileSync(join(repo, "new.md"), "mine too\n");
  // the second time there is nothing to put away
  for (const _ of [1, 2]) {
    await run("update");
    assert.equal(await git(repo, "rev-parse", "HEAD"), await git(origin, "rev-parse", branch));
    assert.equal(await git(repo, "status", "--porcelain"), "");
    const stashes = (await git(repo, "stash", "list", "--format=%H %gs")).split("\n");
    assert.equal(stashes.length, 2, stashes.join("\n"));
    assert.match(stashes[0]!, /: before 0\.1\.0$/);
    assert.ok(stashes[1]!.startsWith(older));
    assert.equal(await git(repo, "show", `stash@{0}:${log}`), "mine");
    assert.equal(await git(repo, "show", "stash@{0}^3:new.md"), "mine too");
  }

  await run("install");
  if (!MAC) {
    // npm installs fsevents only on macOS
    const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8")) as Any;
    const v = lock.packages["node_modules/fsevents"].version;
    const dir = join(repo, "node_modules", "fsevents");
    await shell(
      `npm pack fsevents@${v} && mkdir ${dir} && tar -xzf fsevents-${v}.tgz -C ${dir} --strip-components 1`,
      home,
      env,
    );
  }
  await run("doctor");
  await run("practice");

  // the command the page registers, as the shell expands it
  const add = "claude mcp add --scope user reax --";
  const register = blocks.get("register")!.code;
  assert.ok(register.includes(add));
  const argv = (await shell(register.replace(add, "printf '%s\\n'"), home, env)).trim().split("\n");
  assert.equal(argv.length, 3, argv.join("\n"));
  if (claude) {
    await run("register");
    const config = join(home, ".claude.json");
    const settings = JSON.parse(readFileSync(config, "utf8")) as Any;
    const entry = settings.mcpServers.reax;
    assert.deepEqual([entry.command, ...entry.args], argv);
    // what doctor and setup would register is this entry
    const report = JSON.parse(await exec([argv[0]!, argv[1]!, "doctor", "--json"], home, env)) as Any;
    assert.equal(report.clients[0].state, "configured");
    // stands in for starting a session and trusting the folder
    settings.projects = { ...settings.projects, [practice]: { hasTrustDialogAccepted: true } };
    writeFileSync(config, JSON.stringify(settings));
    await run("connected");
  }

  const [ls, signed, lib] = await ask(argv, practice, env, [
    ["inventory_native", "ls"],
    ["inventory_macho", MAC ? "ls" : "fsevents.node"],
    ["inventory_native", "fsevents.node"],
  ]);
  assert.ok(ls.slices.length > 0 && signed.slices.length > 0 && lib.slices.length > 0);
  if (MAC) {
    for (const s of ["check-links", "check-signature", "check-fsevents"]) await run(s);
    const links = /^\t(\S+) \(compatibility/gm;
    const of = (d: Any) => d.slices.map((s: Any) => arch(s.arch)) as string[];
    const archs = out["check-links"]!.split("\n")[0]!.trim().split(" ");
    assert.deepEqual(of(ls).sort(), archs.map(arch).sort());
    for (const s of ls.slices) assert.deepEqual(sorted(s.links), all(out["check-links"]!, links));

    const sig = out["check-signature"]!;
    const team = /^TeamIdentifier=(.*)$/m.exec(sig)![1]!;
    for (const s of signed.slices)
      for (const d of s.signature.codeDirectories) {
        assert.equal(d.identifier, /^Identifier=(.*)$/m.exec(sig)![1]);
        assert.equal(d.team, team === "not set" ? null : team);
      }
    const minos = signed.slices.flatMap((s: Any) =>
      s.loadCommands.filter((c: Any) => c.fields.minos).map((c: Any) => version(c.fields.minos)),
    ) as string[];
    const wanted = all(sig, /^\s*minos (\S+)$/gm).map(version);
    assert.ok(wanted.length > 0 && wanted.every((v) => minos.includes(v)), `${wanted} in ${minos}`);

    const names = all(out["check-fsevents"]!, /^[0-9a-f]+ [A-Z] (\S+)$/gm);
    assert.equal(names.length, 16);
    for (const s of lib.slices) {
      assert.deepEqual(sorted(s.links), all(out["check-fsevents"]!, links));
      assert.deepEqual(sorted(s.exports.names), names);
    }
  }
  if (claude) {
    await run("undo");
    const settings = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as Any;
    assert.equal(settings.mcpServers?.reax, undefined);
  }
});

test("[-RX-FIRSTRUN/runbook] a command the test does not know, one marked wrongly, a missing step, a failing command and wrong expected output each fail", async (t) => {
  blocksOf(PAGE);
  const add = (s: string) => `${PAGE}\n${s}\n`;
  const block = "```bash\ntrue\n```";
  const change = (from: string, to: string) => {
    assert.ok(PAGE.includes(from));
    return PAGE.replace(from, to);
  };
  assert.throws(() => blocksOf(add(block)), /no test comment/);
  assert.throws(() => blocksOf(add(`<!-- test: nonsense -->\n${block}`)), /unknown step nonsense/);
  assert.throws(() => blocksOf(add(`<!-- test: undo, by you -->\n${block}`)), /every step once/);
  assert.throws(() => blocksOf(add("```sh\ntrue\n```")), /bash or text/);
  assert.throws(() => blocksOf(add("```\ntrue\n```")), /bash or text/);
  assert.throws(() => blocksOf(change("test: doctor", "test: doctor, by you")), /"by you" is wrong for doctor/);
  assert.throws(() => blocksOf(change("test: undo, by you", "test: undo")), /"by you" is wrong for undo/);
  assert.throws(() => blocksOf(change("npm ci\n", "npm ci # installs\n")), /a comment inside/);
  assert.throws(() => blocksOf(change(" &&\nnpm ci", "\nnpm ci")), /a cd that/);
  const doctor = /<!-- test: doctor -->\n```bash\n.*?\n```\n\n```text\n.*?\n```\n/s.exec(PAGE)![0];
  assert.throws(() => blocksOf(change(doctor, "")), /every step once/);
  if (!POSIX) return t.diagnostic("the shell part is not run on Windows");
  const { home, env } = tempEnv();
  const b = (code: string, expected: string): Block => ({ step: "x", yours: false, code, expected });
  await runBlock(b("echo one two\necho three", "one ...\nthree"), home, env);
  await assert.rejects(runBlock(b("echo one\nfalse", ""), home, env), /exit 1/);
  await assert.rejects(runBlock(b("false &&\necho after", ""), home, env), /exit 1/);
  await assert.rejects(runBlock(b("echo error: one >&2\necho two", "two"), home, env), /says to stop/);
  await assert.rejects(runBlock(b("echo one", "two"), home, env), /not in/);
  await assert.rejects(runBlock(b("echo one\necho two", "two\none"), home, env), /not in/);
});

test("[-RX-FIRSTRUN/runbook] without ~/RE4exa, the update block changes nothing in the git project the reader is in", async (t) => {
  if (!POSIX) return t.skip("the page is for macOS");
  const { home, env } = tempEnv();
  const { code } = blocksOf(PAGE).find((b) => b.step === "update")!;
  const branch = /git switch (\S+)/.exec(code)![1]!;
  const project = join(home, "project");
  const git = (...args: string[]) => exec(["git", "-C", project, ...args], home, env);
  await exec(["git", "init", "-q", "-b", "main", project], home, env);
  writeFileSync(join(project, "a.txt"), "committed\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first");
  // the page's branch exists here too, so only the failed cd can stop the block
  await git("branch", branch);
  writeFileSync(join(project, "a.txt"), "changed\n");
  writeFileSync(join(project, "new.txt"), "new\n");
  const state = async () => [await git("status", "--porcelain", "-b"), await git("stash", "list"), await git("diff")];
  const before = await state();
  await assert.rejects(shell(code, project, env), /RE4exa/);
  assert.deepEqual(await state(), before);
  // without the chain, the same lines do change it
  await assert.rejects(shell(code.replaceAll(" &&\n", "\n"), project, env));
  assert.notDeepEqual(await state(), before);
});
