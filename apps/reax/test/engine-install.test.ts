// The engines `reax engine install` fetches, for real: download, checksum, unpacking, and one answer of rea's that
// needs each. Expected values come from the fixtures' sources. Needs the network, so it runs when REAX_CORPUS=1.
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { ENGINES, engineProgram, installEngine } from "../src/bridge/engines.ts";
import { closeReaSessions } from "../src/bridge/rea.ts";
import { runOperation } from "../src/ops/registry.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "reax engines-")));
const workspace = join(import.meta.dirname, "..", "fixtures", "bin");
after(() => {
  closeReaSessions();
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const network = process.env.REAX_CORPUS === "1" ? false : "downloads the engines: set REAX_CORPUS=1";
const skip = (name: string) =>
  network || (!ENGINES[name]!.assets[`${process.platform}-${process.arch}`] && `no ${name} build for this machine`);
const call = async (args: object) => JSON.stringify((await runOperation("rea.call", args, { workspace, home })).data);

test("Kuna is installed, twice at once too, and decompiles a program", { skip: skip("kuna") }, async () => {
  const both = await Promise.all([installEngine(home, "kuna"), installEngine(home, "kuna")]);
  for (const r of both) assert.equal(r.path, engineProgram(home, "kuna"));
  assert.deepEqual(readdirSync(join(home, "engines")), [`kuna-${ENGINES.kuna!.version}`]);
  const code = await call({
    tool: "procedure_pseudo_code",
    open: "hello-x86_64-linux-gnu.2.28-g",
    arguments: { procedure: "main" },
  });
  assert.match(code, /printf/);
});

test("WABT is installed over a folder without its program, and reads a module", { skip: skip("wabt") }, async () => {
  const { path } = await installEngine(home, "wabt");
  rmSync(path);
  assert.equal((await installEngine(home, "wabt")).reused, false);
  assert.match(await call({ tool: "inspect_wasm_artifact", arguments: { path: "hello-wasm32-wasi-s.wasm" } }), /wasi/);
});

test("JADX is installed, and gives back the source of an Android app", { skip: skip("jadx") }, async () => {
  assert.match(String((await installEngine(home, "jadx")).needs), /JDK/);
  const android = join(import.meta.dirname, "fixtures", "android");
  const ask = async (tool: string, args: object) => {
    const call = { tool, arguments: { path: "notes.apk", ...args } };
    return JSON.stringify((await runOperation("rea.call", call, { workspace: android, home })).data);
  };
  // the values stand in fixtures/android/src
  const app = await ask("inspect_android_package", {});
  for (const x of ["org.example.reaxnotes", "1.2", "android.permission.INTERNET"]) assert.ok(app.includes(x), x);
  const class_name = "org.example.reaxnotes.Notes";
  assert.match(await ask("inspect_android_class", { class_name }), /https:\/\/notes\.example\.org\/sync/);
  const code = await ask("inspect_android_method", { class_name, method_name: "unlock" });
  for (const x of ["* 31", "% 1009 == 412"]) assert.ok(code.includes(x), x);
});

test("Apktool is installed, and gives back an Android app's texts and manifest", {
  skip: skip("apktool"),
}, async () => {
  assert.match(String((await installEngine(home, "apktool")).needs), /Java/);
  const at = join(import.meta.dirname, "fixtures", "android");
  const ask = async (args: object) => {
    const call = { tool: "decode_android_resources", arguments: { path: "notes.apk", ...args } };
    return JSON.stringify((await runOperation("rea.call", call, { workspace: at, home })).data);
  };
  // the values stand in fixtures/android/src
  const all = await ask({});
  for (const x of ["org.example.reaxnotes", "android.permission.INTERNET", "This note is locked", "Sync now", '["de"]'])
    assert.ok(all.includes(x), x);
  assert.match(await ask({ locale: "de" }), /Diese Notiz ist gesperrt/);
});

test("YARA is installed, and finds what a rule describes and nothing else", { skip: skip("yara") }, async () => {
  await installEngine(home, "yara");
  const at = join(home, "yara work");
  mkdirSync(at);
  copyFileSync(join(import.meta.dirname, "fixtures", "android", "notes.apk"), join(at, "notes.apk"));
  const rules = `rule zip_with_code { strings: $a = "classes.dex" $b = { 50 4B 03 04 } condition: $b at 0 and $a }
rule not_there { strings: $a = "no such text" condition: $a }`;
  writeFileSync(join(at, "r.yar"), rules);
  const call = { tool: "inspect_yara_matches", arguments: { path: "notes.apk", rule_paths: ["r.yar"] } };
  const found = JSON.stringify((await runOperation("rea.call", call, { workspace: at, home })).data);
  // every place where the file holds the name, found without YARA
  const apk = readFileSync(join(at, "notes.apk"));
  for (let i = apk.indexOf("classes.dex"); i >= 0; i = apk.indexOf("classes.dex", i + 1))
    assert.ok(found.includes(`"file_offset":${i},"length":11`), String(i));
  assert.match(found, /zip_with_code/);
  assert.doesNotMatch(found, /not_there/);
});

test("Wakaru is installed, and splits packed JavaScript into its modules", { skip: skip("wakaru") }, async () => {
  await installEngine(home, "wakaru");
  const at = join(home, "wakaru work");
  mkdirSync(at);
  // what webpack 5 makes of two small modules and an entry
  const packed = `(()=>{var e={10:(e,t,n)=>{n.d(t,{A:()=>r});const r=(e,t)=>void 0===e?null:e.price*t.quantity},20:(e,t,n)=>{n.d(t,{u:()=>r});const r="https://shop.example.org/cart"}},t={};function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);var r=n(10),o=n(20);console.log(o.u,(0,r.A)({price:3},{quantity:7}))})();`;
  writeFileSync(join(at, "app.js"), packed);
  const call = { tool: "recover_javascript_sources", arguments: { path: "app.js", output_directory: "out" } };
  await runOperation("rea.call", call, { workspace: at, home });
  const module = (name: string) => readFileSync(join(at, "out", "modules", name), "utf8");
  assert.match(module("module-10.js"), /\.price \* \w+\.quantity/);
  assert.match(module("module-20.js"), /https:\/\/shop\.example\.org\/cart/);
});

for (const [name, e] of Object.entries(ENGINES))
  if (!e.assets[`${process.platform}-${process.arch}`])
    test(`${name}, which is not for this machine, is not downloaded, and the error says what to do instead`, async () => {
      await assert.rejects(
        installEngine(home, name, () => assert.fail("downloaded")),
        (x) => isCoreError(x, "engine_unavailable") && String(x.detail?.remediation).includes(e.otherwise ?? e.env),
      );
    });
