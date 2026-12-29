// The bridge to rea and the engine installer (src/bridge). The rea process is the installed package
// itself. Expected values come from the database made below and from the arguments given.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { ENGINES, engineProgram, installEngine } from "../src/bridge/engines.ts";
import { closeReaSessions, reaArguments, reaEnv, reaSession } from "../src/bridge/rea.ts";
import { operation, runOperation } from "../src/ops/registry.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "reax-rea-")));
const workspace = join(root, "w");
const home = join(root, "home");
mkdirSync(workspace);
mkdirSync(home);
const ctx = { workspace, home };
after(() => {
  closeReaSessions();
  // Windows holds a file for a moment after its process ended
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const db = new DatabaseSync(join(workspace, "t.db"));
db.exec("CREATE TABLE customer(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO customer(name) VALUES ('Ada')");
db.close();

// biome-ignore lint/suspicious/noExplicitAny: answers of many shapes
const data = async (name: string, args: object) => (await runOperation(name, args, ctx)).data as Record<string, any>;

test("rea.tools finds a tool by words, gives one tool's arguments, and pages", async () => {
  const all = await data("rea.tools", { limit: 5 });
  assert.equal(all.items.length, 5);
  assert.equal(all.page.next, 5);
  assert.ok(all.page.total > 250, `${all.page.total} tools`);
  assert.equal((await data("rea.tools", { query: "sqlite database" })).items[0].name, "inspect_sqlite_database");
  const one = await data("rea.tools", { name: "inspect_sqlite_database" });
  assert.deepEqual(one.input.required, ["path"]);
  assert.deepEqual((await data("rea.tools", { query: "zzqqxx" })).items, []);
});

test("rea.call runs a tool on a workspace file and says that the answer is rea's", async () => {
  const r = await runOperation(
    "rea.call",
    { tool: "inspect_sqlite_database", arguments: { path: "t.db", table: "customer" } },
    ctx,
  );
  assert.equal(r.coverage, "partial");
  assert.equal(operation("rea.call").untrusted, true);
  assert.equal(operation("rea.call").effect, "exec");
  assert.match(r.limitations[0]!, /reax has not checked it/);
  const s = JSON.stringify(r.data);
  assert.match(s, /CREATE TABLE customer/);
  assert.match(s, /Ada/);
});

test("calls made at the same time each get the answer about the file they opened", async () => {
  const names = Array.from({ length: 6 }, (_, i) => `f${i}.js`);
  for (const n of names) writeFileSync(join(workspace, n), `module.exports = ${JSON.stringify(n)};\n`);
  const answers = await Promise.all(names.map((open) => data("rea.call", { tool: "inspect_artifact", open })));
  for (const [i, a] of answers.entries()) assert.equal(a.result.subject.name, names[i]);
});

test("rea.call refuses an unknown tool, a path outside the workspace and arguments that are no object", async () => {
  const fails = (args: object, code: Parameters<typeof isCoreError>[1]) =>
    assert.rejects(runOperation("rea.call", args, ctx), (e) => isCoreError(e, code) || assert.fail(String(e)));
  await fails({ tool: "inspect_sqlite" }, "bad_request");
  await fails({ tool: "inspect_sqlite_database", arguments: { path: "../home" } }, "path_outside_workspace");
  await fails({ tool: "inspect_sqlite_database", open: join(root, "..") }, "path_outside_workspace");
  await fails({ tool: "inspect_sqlite_database", arguments: ["t.db"] }, "bad_request");
  await fails({ tool: "inspect_sqlite_database", arguments: { path: "none.db" } }, "rea_failed");
});

test("path arguments become absolute, in lists too; the others pass unchanged", () => {
  const given = { path: "t.db", candidate_paths: ["t.db"], device_path: "/sdcard/x", max_paths: 3 };
  const abs = join(workspace, "t.db");
  assert.deepEqual(reaArguments(workspace, home, given), { ...given, path: abs, candidate_paths: [abs] });
  // a name reax has never seen is checked like the others
  assert.throws(
    () => reaArguments(workspace, home, { some_new_path: join(root, "..") }),
    (e) => isCoreError(e, "path_outside_workspace"),
  );
});

test("rea's environment holds paths and engine settings, and no keys", () => {
  const env = reaEnv(home, {
    PATH: "/bin",
    HOME: "/h",
    GHIDRA_INSTALL_DIR: "/g",
    ANTHROPIC_API_KEY: "k",
    GH_TOKEN: "t",
  });
  assert.equal(env.GHIDRA_INSTALL_DIR, "/g");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.ok(env.PATH!.endsWith("/bin"));
});

test("a rea process that ended is replaced on the next call, and a cancelled call ends", async () => {
  const s = reaSession(workspace, home);
  await s.tools;
  s.close();
  assert.ok(s.dead);
  assert.equal((await data("rea.tools", { limit: 1 })).items.length, 1);
  const signal = AbortSignal.abort(new Error("stopped"));
  await assert.rejects(runOperation("rea.call", { tool: "binary_session" }, { ...ctx, signal }), /stopped/);
});

const here = `${process.platform}-${process.arch}`;
for (const [name, e] of Object.entries(ENGINES))
  test(`engine install ${name} refuses a download that is not the recorded file and leaves nothing behind`, {
    skip: !e.assets[here] && `no ${name} build for this machine`,
  }, async () => {
    await assert.rejects(
      installEngine(home, name, async () => new Uint8Array([1, 2, 3])),
      (x) => isCoreError(x, "engine_failed") && /nothing was installed/.test(String(x.detail?.why)),
    );
    assert.equal(engineProgram(home, name), null);
    assert.ok(!readdirSync(home).includes("engines"));
    // an installed one is used as it is, without a download, and rea is told where it is
    const file = join(
      home,
      "engines",
      `${name}-${e.version}`,
      `${e.program}${process.platform === "win32" ? ".exe" : ""}`,
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    assert.equal((await installEngine(home, name, () => assert.fail("downloaded"))).reused, true);
    assert.equal(reaEnv(home, {})[e.env], e.envIs === "program" ? file : dirname(file));
    assert.equal(reaEnv(home, { [e.env]: "/mine" })[e.env], "/mine");
    rmSync(join(home, "engines"), { recursive: true });
  });

test("engine install names the engines it knows", async () => {
  await assert.rejects(installEngine(home, "toString"), (x) => isCoreError(x, "bad_request"));
});

test("guide.read gives leanrea's guide and rea's", async () => {
  assert.match((await data("guide.read", {})).text, /^---\r?\nname: leanrea/);
  assert.match((await data("guide.read", { guide: "rea" })).text, /rea/i);
});
