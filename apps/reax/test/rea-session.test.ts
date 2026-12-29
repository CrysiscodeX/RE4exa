// The life of the rea process (src/bridge/rea.ts), with a stand-in for the rea-agents package that fails
// where the real one cannot be made to: it does not start, does not answer, or is stopped during a call.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isCoreError } from "@re4exa/core/errors";
import { ENGINES } from "../src/bridge/engines.ts";
import { closeReaSessions } from "../src/bridge/rea.ts";
import { serveStdio } from "../src/mcp/stdio.ts";
import { OPERATIONS, runOperation } from "../src/ops/registry.ts";
import type { OpResult } from "../src/ops/types.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "reax-rea-session-")));
const stub = join(root, "stub");
const home = join(root, "home");
for (const d of [stub, home, join(root, "w")]) mkdirSync(d);
writeFileSync(join(stub, "package.json"), '{"name":"rea-agents","version":"0.0.0","bin":{"rea":"s.mjs"}}');
// starts.txt gets the PID of each start; the file `first` says how the first one misbehaves
writeFileSync(
  join(stub, "s.mjs"),
  `import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const file = (n) => new URL(n, import.meta.url);
appendFileSync(file("starts.txt"), process.pid + "\\n");
const starts = readFileSync(file("starts.txt"), "utf8").trim().split("\\n").length;
const bad = starts === 1 ? readFileSync(file("first"), "utf8") : "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const tool = (name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
// like rea, it goes on for a while after its input ended
createInterface({ input: process.stdin }).on("close", () => setTimeout(() => process.exit(), 30_000)).on("line", (l) => {
  const { id, method, params } = JSON.parse(l);
  if (method === "initialize") send(bad === "start" ? { id, error: { message: "busy" } } : { id, result: {} });
  if (method === "tools/list") send({ id, result: { tools: ["env", "big", "wait"].map(tool) } });
  if (method === "ping") send({ id, result: {} });
  if (method !== "tools/call") return;
  if (bad === "stuck") for (;;);
  const text = { env: () => JSON.stringify(process.env), big: () => "\\u6f22".repeat(200_000) }[params.name];
  if (text) send({ id, result: { content: [{ type: "text", text: text() }] } });
});
`,
);
process.env.REAX_REA = stub;

const starts = () => {
  const f = join(stub, "starts.txt");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map(Number) : [];
};
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const until = async (what: () => boolean, why: string) => {
  for (let i = 0; i < 200 && !what(); i++) await sleep(50);
  assert.ok(what(), why);
};
const first = (how: string) => writeFileSync(join(stub, "first"), how);
const call = (args: object, signal?: AbortSignal, workspace = join(root, "w")) =>
  runOperation("rea.call", args, { workspace, home, ...(signal ? { signal } : {}) });
// biome-ignore lint/suspicious/noExplicitAny: answers of many shapes
const result = (r: OpResult) => (r.data as any).result;

beforeEach(() => {
  closeReaSessions();
  rmSync(join(stub, "starts.txt"), { force: true });
  first("");
});
after(async () => {
  closeReaSessions();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a rea that fails to start is replaced on the next call", async () => {
  first("start");
  await assert.rejects(call({ tool: "env" }), (e) => isCoreError(e, "engine_failed"));
  assert.ok(result(await call({ tool: "env" })).PATH ?? true);
  assert.equal(starts().length, 2);
  await until(() => !alive(starts()[0]!), "the first one has ended");
});

test("a rea that is stuck is ended after the time limit, and the call that waits gets a new one", async () => {
  first("stuck");
  const slow = assert.rejects(call({ tool: "env", timeout_ms: 1000 }), (e) => isCoreError(e, "engine_timeout"));
  const next = call({ tool: "env" });
  await slow;
  assert.equal(typeof result(await next), "object");
  assert.equal(starts().length, 2);
  await until(() => !alive(starts()[0]!), "the stuck one has ended");
});

test("a rea that answers after a call was stopped is kept, and a call cancelled while it waits ends at once", async () => {
  const stop = new AbortController();
  const queued = new AbortController();
  const running = assert.rejects(call({ tool: "wait" }, stop.signal), /enough/);
  const waiting = assert.rejects(call({ tool: "env" }, queued.signal), /not needed/);
  await until(() => starts().length === 1, "started");
  queued.abort(new Error("not needed"));
  await waiting;
  stop.abort(new Error("enough"));
  await running;
  await call({ tool: "env" });
  assert.equal(starts().length, 1);
});

test("at most four rea processes are kept, and one is started again after an engine was installed", async () => {
  for (let i = 0; i < 6; i++) {
    mkdirSync(join(root, `w${i}`));
    await call({ tool: "env" }, undefined, join(root, `w${i}`));
  }
  assert.equal(starts().length, 6);
  await until(() => starts().filter(alive).length <= 4, "two have ended");
  assert.equal(starts().filter(alive).length, 4);
  const e = ENGINES.kuna!;
  const kuna = join(home, "engines", `kuna-${e.version}`, `${e.program}${process.platform === "win32" ? ".exe" : ""}`);
  mkdirSync(dirname(kuna), { recursive: true });
  writeFileSync(kuna, "");
  assert.equal(result(await call({ tool: "env" }, undefined, join(root, "w5")))[e.env], kuna);
  rmSync(join(home, "engines"), { recursive: true });
});

test("an answer of many bytes is kept in a file, and a cut text says so", async () => {
  const r = await call({ tool: "big" });
  assert.equal(JSON.parse(readFileSync(result(r).file, "utf8")), "漢".repeat(200_000));
  assert.match(r.limitations.join(), /only its start is here/);
  assert.match(r.text, /text cut at 8000 characters/);
});

test("a signal that ends reax during a call ends rea too", { skip: process.platform === "win32" }, async () => {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const args = ["--conditions=source", "--disable-warning=ExperimentalWarning", cli, "op", "rea.call", "tool=wait"];
  const env = { ...process.env, REAX_HOME: home };
  const reax = spawn(process.execPath, args, { cwd: join(root, "w"), env, stdio: "ignore" });
  const ended = new Promise((r) => reax.on("exit", (_code, signal) => r(signal)));
  await until(() => starts().length === 1, "rea started");
  await sleep(500); // the call is on its way
  reax.kill("SIGTERM");
  assert.equal(await ended, "SIGTERM");
  await until(() => !alive(starts()[0]!), "rea has ended");
});

test("a call still running a while after the client closed its end is cancelled", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let cancelled = false;
  const op = {
    ...OPERATIONS.find((o) => o.name === "guide.read")!,
    run: (ctx: { signal?: AbortSignal }) =>
      new Promise<OpResult>((_ok, fail) =>
        ctx.signal!.addEventListener("abort", () => {
          cancelled = true;
          fail(new Error("cancelled"));
        }),
      ),
  };
  const done = serveStdio({ input, output, workspace: root, log: () => {}, ops: [op], drainMs: 100 });
  input.end('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"guide_read","arguments":{}}}\n');
  // the server's own timer does not keep a process alive that waits for nothing else
  const keep = setInterval(() => {}, 1000);
  await done.finally(() => clearInterval(keep));
  assert.ok(cancelled);
});
