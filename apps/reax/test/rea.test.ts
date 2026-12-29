// The bridge to rea and the engine installer (src/bridge). The rea process is the installed package
// itself. Expected values come from the database made below and from the arguments given.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { ENGINES, engineProgram, installEngine } from "../src/bridge/engines.ts";
import { closeReaSessions, prepareKuna, reaArguments, reaEnv, reaSession } from "../src/bridge/rea.ts";
import { engineList, engineListText, reaState } from "../src/bridge/status.ts";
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
  const text = async (args: object) => (await runOperation("rea.tools", args, ctx)).text;
  assert.match(await text({ name: "inspect_sqlite_database" }), /\narguments: \{.*"path"/);
  assert.match(await text({ limit: 5 }), /^\d+ tools; these are 1 to 5; next offset 5\n/);
  assert.match((await runOperation("rea.tools", { query: "zzqqxx" }, ctx)).limitations.join(), /try others/);
});

test("rea.tools finds the tools for the words people use, and those that reax's own texts name", async () => {
  for (const [query, tool] of [
    ["decompiling", "procedure_pseudo_code"],
    ["call graphs", "get_call_graph"],
    ["WebAssembly", "inspect_wasm_artifact"],
    [".NET", "inspect_managed_artifact"],
    ["Android", "inspect_android_package"],
    ["Electron", "inspect_electron_page"],
    ["SQLite", "inspect_sqlite_database"],
    ["firmware", "extract_firmware"],
  ]) {
    const { items } = await data("rea.tools", { query, limit: 300 });
    const names = (items as { name: string }[]).map((i) => i.name);
    assert.ok(names.includes(tool!), `${query}: ${names.slice(0, 8)}`);
  }
  const some = await runOperation("rea.tools", { query: "sqlite zzqqxx" }, ctx);
  assert.match(some.limitations.join(), /at least one/);
  assert.equal(some.coverage, "partial");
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

/** rea's tool as it describes itself. */
const live = async (name: string) => (await reaSession(workspace, home).tools).find((t) => t.name === name)!;
const none = { name: "some_tool", inputSchema: {} };
const outside = (args: object) =>
  assert.rejects(runOperation("rea.call", args, ctx), (e) => isCoreError(e, "path_outside_workspace"));

test("a path inside another argument is held to the workspace too, and nothing is written into .git", async () => {
  const secret = join(root, "home");
  const tool = "export_environment_bundle";
  await outside({ tool, arguments: { source: { kind: "evidence-file", path: secret } } });
  await outside({ tool, arguments: { package_tarball: secret } });
  await outside({ tool: "measure_build_task", arguments: { bundle: secret } });
  await outside({ tool: "trace_web_source_location", arguments: { source_map: { path: secret } } });
  await outside({ tool: "trace_dylib_resolution", arguments: { roots: [secret] } });
  const inside = { source: { kind: "evidence-file", path: "e.json" } };
  assert.deepEqual(reaArguments(workspace, home, await live(tool), inside), {
    source: { kind: "evidence-file", path: join(workspace, "e.json") },
  });
  await outside({ tool: "reset_investigation", arguments: { save_path: ".git/HEAD" } });
  await outside({ tool: "extract_artifact", arguments: { output_root: ".git/hooks" } });
  await outside({ tool: "export_evidence_bundle", arguments: { path: ".git/hooks/pre-commit" } });
  // a path inside a firmware image is none of this machine, and a program to start is rarely in the workspace
  const image = { view: { file_path: "/etc/passwd" } };
  assert.deepEqual(reaArguments(workspace, home, await live("inspect_uefi_firmware"), image), image);
  const program = { executable: process.execPath };
  assert.deepEqual(reaArguments(workspace, home, await live("start_gdb_session"), program), program);
});

test("path arguments become absolute, in lists too; the others pass unchanged", () => {
  const given = { path: "t.db", candidate_paths: ["t.db"], device_path: "/sdcard/x", max_paths: 3 };
  const abs = join(workspace, "t.db");
  assert.deepEqual(reaArguments(workspace, home, none, given), { ...given, path: abs, candidate_paths: [abs] });
  // a name reax has never seen is checked like the others
  assert.throws(
    () => reaArguments(workspace, home, none, { some_new_path: join(root, "..") }),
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
      (x) => isCoreError(x, "engine_install_failed") && /not the recorded file/.test(String(x.detail?.why)),
    );
    assert.equal(engineProgram(home, name), null);
    assert.ok(!readdirSync(home).includes("engines"));
    // an installed one is used as it is, without a download, and rea is told where it is
    const exe = process.platform === "win32" && !extname(e.program) ? ".exe" : "";
    const file = join(home, "engines", `${name}-${e.version}`, `${e.program}${exe}`);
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
  assert.match((await data("guide.read", { guide: "rea" })).text, /references\/native-and-artifacts\.md/);
  const reference = "references/native-and-artifacts.md";
  assert.match((await data("guide.read", { guide: "rea", reference })).text, /^# /m);
  for (const args of [{ reference }, { guide: "rea", reference: "../SKILL.md" }])
    await assert.rejects(runOperation("guide.read", args, ctx), (e) => isCoreError(e, "bad_request"));
});

test("engine list counts every tool of rea's once, and says what to do for those that wait", async () => {
  const l = await engineList(home, workspace);
  assert.ok(!("error" in l.rea), JSON.stringify(l.rea));
  const waiting = l.rea.waiting.flatMap((w) => w.tools);
  assert.equal(l.rea.ready + l.rea.need_open_program + waiting.length, l.rea.tools);
  assert.equal(l.rea.tools, (await data("rea.tools", { limit: 1 })).page.total);
  // no engine is installed in this home
  assert.deepEqual(
    l.engines.map((e) => e.path),
    l.engines.map(() => null),
  );
  if (!process.env.REA_JADX_MCP_JAR)
    assert.equal(l.rea.waiting.find((w) => w.tools.includes("inspect_android_class"))?.why, "reax engine install jadx");
  assert.match(engineListText(l), /jadx +not installed; reax engine install jadx\n/);
});

test("engine list sorts rea's report: ways to work, opened programs, reasons on one line", () => {
  const rea = reaState("1", {
    tool_availability: {
      groups: [
        { names: ["a", "b"], available: true },
        { names: ["c"], available: false, reason: "target_required", remediation: "open it" },
        { names: ["d"], modes: [{ available: false, remediation: "x" }, { available: true }] },
        { names: ["e", "f", "g", "h"], modes: [{ available: false, remediation: "get\nE" }] },
      ],
    },
    analysis_provider_candidates: [
      { provider: { name: "K" }, availability: { status: "available" } },
      { provider: { name: "G" }, availability: { status: "unavailable" } },
    ],
  });
  const waiting = [{ tools: ["e", "f", "g", "h"], why: "get\nE" }];
  assert.deepEqual(rea, { version: "1", tools: 8, ready: 3, need_open_program: 1, decompilers: ["K"], waiting });
  assert.match(engineListText({ engines: [], rea }), /\n {4}e, f, g and 1 more\n {6}get E$/);
  assert.throws(() => reaState("1", {}), /no list of tools/);
});

test("an empty setting is left out: rea does not start with an empty JAVA_HOME", () => {
  assert.equal("JAVA_HOME" in reaEnv(home, { JAVA_HOME: "" }), false);
  assert.equal(reaEnv(home, { JAVA_HOME: "/j" }).JAVA_HOME, "/j");
});

test("what rea needs on a Mac for Kuna is built by rea's own function, once, and only for Kuna", async () => {
  const kuna = process.env.REA_KUNA_COMMAND;
  const h = join(root, "mac");
  mkdirSync(h);
  try {
    delete process.env.REA_KUNA_COMMAND;
    assert.equal(await prepareKuna(h, "darwin"), null);
    assert.deepEqual(readdirSync(h), [], "without Kuna nothing is started");
    process.env.REA_KUNA_COMMAND = join(h, "kuna");
    assert.equal(await prepareKuna(h, "linux"), null);
    assert.deepEqual(readdirSync(h), []);
    // the installed rea has the function; on Windows it refuses, as rea has no use for it there
    if (process.platform !== "win32") assert.equal(await prepareKuna(h, "darwin"), null);
    const twice = [prepareKuna(h, "darwin"), prepareKuna(h, "darwin")];
    assert.equal(twice[0], twice[1], "two calls at once share one build");
    await twice[0];
    const other = join(root, "mac2");
    mkdirSync(other);
    process.env.REAX_REA = join(root, "no-rea");
    assert.match(String(await prepareKuna(other, "darwin")), /not installed|readable package/);
    delete process.env.REAX_REA;
    if (process.platform !== "win32")
      assert.equal(await prepareKuna(other, "darwin"), null, "a failure is not kept: the next call tries again");
  } finally {
    delete process.env.REAX_REA;
    if (kuna === undefined) delete process.env.REA_KUNA_COMMAND;
    else process.env.REA_KUNA_COMMAND = kuna;
  }
});
