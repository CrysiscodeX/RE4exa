// inventory.pe against llvm-readobj 18: the header mitigations on the zig corpus and extra fixtures
// (bench/oracle/pesec.json) and the load configuration of the real MSVC-built DLLs LearnHarness
// ships (bench/corpus/pesec.facts.json; needs the npm registry, so REAX_CORPUS=1).
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { corpusDir, fetchCorpus, loadManifest, localPath, PESEC_FACTS } from "../scripts/corpus.ts";
import { EXTRA } from "../scripts/extra-fixtures.ts";
import type { PeSecKey } from "../scripts/oracle-formats.ts";
import { buildSynth, SYNTH, type SynthPe } from "../scripts/pe-synth.ts";
import { runOperation } from "../src/ops/registry.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
const KEY = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "pesec.json"), "utf8")).files as Record<
  string,
  PeSecKey
>;
const FACTS = JSON.parse(readFileSync(PESEC_FACTS, "utf8")).facts as Record<string, PeSecKey>;
const skip = process.env.REAX_CORPUS === "1" ? false : "needs the npm registry: set REAX_CORPUS=1 (every CI lane does)";
const refused = (e: unknown) => isCoreError(e) && e.code === "bad_request";
const sorted = (a: string[]) => [...a].sort();

/** The flags LLVM 18 has no name for and so leaves out, in the made files that set them. */
const NEWER = [
  "RF_INSTRUMENTED",
  "RF_ENABLE",
  "RF_STRICT",
  "RETPOLINE_PRESENT",
  "XFG_ENABLED",
  "CASTGUARD_PRESENT",
  "MEMCPY_PRESENT",
];
const NOT_IN_LLVM: Record<string, string[]> = {
  "synth-pe32plus-newest": NEWER,
  "synth-pe32-newest": NEWER,
  "synth-pe32-unnamed-flag": ["0x200000"],
};

/** reax's reading of one file, compared with LLVM's: the same mitigation bits, the same load config. */
function same(d: Any, k: PeSecKey & { pefile?: Record<string, string> }, label: string) {
  assert.deepStrictEqual(sorted(d.mitigations.dllCharacteristics), sorted(k.dllCharacteristics), label);
  if (!k.loadConfig) return assert.equal(d.loadConfig, null, label);
  const lc = d.loadConfig;
  assert.equal(lc.size, k.loadConfig.size, label);
  assert.equal(lc.guardFlagsRaw, k.loadConfig.guardFlagsRaw, label);
  assert.deepStrictEqual(
    sorted(lc.guardFlags),
    sorted([...k.loadConfig.guardFlags, ...(NOT_IN_LLVM[label] ?? [])]),
    label,
  );
  assert.equal(lc.seHandlerCount, k.loadConfig.seHandlerCount, label);
  assert.equal(lc.guardCFFunctionCount, k.loadConfig.guardCFFunctionCount, label);
  // every field LLVM prints; LLVM 18 prints no code integrity and nothing after GuardEHContinuationCount
  const typed: Record<string, string> = {
    TimeDateStamp: `0x${lc.timeDateStamp.toString(16).toUpperCase()}`,
    MajorVersion: `0x${Number(lc.version.split(".")[0]).toString(16).toUpperCase()}`,
    MinorVersion: `0x${Number(lc.version.split(".")[1]).toString(16).toUpperCase()}`,
    GlobalFlagsClear: `0x${lc.globalFlagsClear.toString(16).toUpperCase()}`,
    GlobalFlagsSet: `0x${lc.globalFlagsSet.toString(16).toUpperCase()}`,
  };
  // pefile (and the Windows SDK's header) put ProcessHeapFlags before ProcessAffinityMask in the
  // 32-bit layout; LLVM 18 has them the other way round. Where pefile has a key, reax follows it.
  for (const [name, v] of Object.entries(k.loadConfig.fields))
    if (!k.pefile?.[name]) assert.equal(typed[name] ?? lc.fields[name], v, `${label} ${name}`);
  for (const [name, v] of Object.entries(k.pefile ?? {})) assert.equal(lc.fields[name], v, `${label} ${name} (pefile)`);
}

test("[+rea.tool/inspect_pe_load_config] header mitigations equal llvm-readobj's on every zig and extra PE; images without a load configuration say so", async () => {
  let n = 0;
  for (const [key, k] of Object.entries(KEY)) {
    if (key.startsWith("synthetic/")) continue;
    const extra = key.startsWith("extra/");
    const r = await runOperation(
      "inventory.pe",
      { path: extra ? key.slice(6) : key },
      { workspace: extra ? EXTRA : BIN },
    );
    same(r.data, k, key);
    assert.equal(r.coverage, "complete", key);
    n++;
  }
  assert.ok(n >= 4, `${n} PE files compared`);
});

test("[+rea.tool/inspect_pe_load_config] every field of a PE32 and a PE32+ load configuration, with a different value in each, equals llvm-readobj's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-synth-"));
  try {
    for (const c of SYNTH) {
      writeFileSync(join(dir, `${c.name}.exe`), buildSynth(c));
      const r = await runOperation("inventory.pe", { path: `${c.name}.exe` }, { workspace: dir });
      const k = KEY[`synthetic/${c.name}`]!;
      same(r.data, k, c.name);
      assert.ok(Object.keys(k.loadConfig!.fields).length >= (c.size >= 0xac ? 29 : 20), `${c.name}: fields compared`);
      assert.equal((r.data as Any).loadConfig.guardCFFunctionStride, c.guardFlags >>> 28);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** What inventory.pe says about one made file. */
async function made(c: Partial<SynthPe>, change = (b: Buffer): Buffer => b): Promise<Any> {
  const dir = mkdtempSync(join(tmpdir(), "reax-synth-"));
  try {
    const b = buildSynth({ name: "made", plus: true, size: 0x140, guardFlags: 0, dllCharacteristics: 0x4140, ...c });
    writeFileSync(join(dir, "made.exe"), change(b));
    return await runOperation("inventory.pe", { path: "made.exe" }, { workspace: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("[+rea.tool/inspect_pe_load_config] every guard flag that has a name, the code integrity fields and the last five fields of a structure of 0x140 or 0xc0 bytes", async () => {
  // the values a separate reader in Python finds in the two files, at the offsets of Microsoft's declaration
  const want: Record<string, Record<string, string>> = {
    "synth-pe32plus-newest": {
      CodeIntegrityFlags: "0x946F",
      CodeIntegrityCatalog: "0xDEB9",
      CodeIntegrityCatalogOffset: "0x724D2803",
      GuardXFGCheckFunctionPointer: "0x87623D18F3CEA984",
      GuardXFGDispatchFunctionPointer: "0xAF8A65401BF6D1AC",
      GuardXFGTableDispatchFunctionPointer: "0xD7B28D68431EF9D4",
      CastGuardOsDeterminedFailureMode: "0xFFDAB5906B4621FC",
      GuardMemcpyFunctionPointer: "0x2702DDB8936E4924",
    },
    "synth-pe32-newest": {
      CodeIntegrityFlags: "0x7C57",
      CodeIntegrityCatalog: "0xC6A1",
      CodeIntegrityCatalogOffset: "0x5A3510EB",
      GuardXFGCheckFunctionPointer: "0x56310CE7",
      GuardXFGDispatchFunctionPointer: "0xEAC5A07B",
      GuardXFGTableDispatchFunctionPointer: "0x7E59340F",
      CastGuardOsDeterminedFailureMode: "0x12EDC8A3",
      GuardMemcpyFunctionPointer: "0xA6815C37",
    },
  };
  for (const [name, fields] of Object.entries(want)) {
    const r = await made(SYNTH.find((c) => c.name === name)!);
    assert.equal(r.coverage, "complete", name);
    assert.deepStrictEqual(r.limitations, [], name);
    const lc = r.data.loadConfig;
    for (const [n, v] of Object.entries(fields)) assert.equal(lc.fields[n], v, `${name} ${n}`);
    assert.deepStrictEqual(Object.keys(lc.fields).slice(-5), Object.keys(fields).slice(-5), name);
    assert.deepStrictEqual(
      lc.guardFlags,
      [
        "CF_INSTRUMENTED",
        "CFW_INSTRUMENTED",
        "CF_FUNCTION_TABLE_PRESENT",
        "SECURITY_COOKIE_UNUSED",
        "PROTECT_DELAYLOAD_IAT",
        "DELAYLOAD_IAT_IN_ITS_OWN_SECTION",
        "CF_EXPORT_SUPPRESSION_INFO_PRESENT",
        "CF_ENABLE_EXPORT_SUPPRESSION",
        "CF_LONGJUMP_TABLE_PRESENT",
        "RF_INSTRUMENTED",
        "RF_ENABLE",
        "RF_STRICT",
        "RETPOLINE_PRESENT",
        "EH_CONTINUATION_TABLE_PRESENT",
        "XFG_ENABLED",
        "CASTGUARD_PRESENT",
        "MEMCPY_PRESENT",
        "CF_FUNCTION_TABLE_SIZE_9BYTES",
      ],
      name,
    );
  }
});

test("[-rea.tool/inspect_pe_load_config] a flag without a name is listed as its number, and a structure longer than the fields read here is partial", async () => {
  const unnamed = await made(SYNTH.find((c) => c.name === "synth-pe32-unnamed-flag")!);
  assert.deepStrictEqual(unnamed.data.loadConfig.guardFlags, [
    "CF_INSTRUMENTED",
    "CF_FUNCTION_TABLE_PRESENT",
    "0x200000",
  ]);
  assert.equal(unnamed.coverage, "complete");
  // each bit of 0 to 27 alone is one entry, and those without a name are their number
  const numbers: string[] = [];
  for (let bit = 0; bit < 28; bit++) {
    const { guardFlags } = (await made({ guardFlags: 2 ** bit })).data.loadConfig;
    assert.equal(guardFlags.length, 1, `bit ${bit}`);
    if (!guardFlags[0].startsWith("0x")) continue;
    assert.equal(Number(guardFlags[0]), 2 ** bit);
    numbers.push(guardFlags[0]);
  }
  assert.deepStrictEqual(numbers, [
    "0x1",
    "0x2",
    "0x4",
    "0x8",
    "0x10",
    "0x20",
    "0x40",
    "0x80",
    "0x200000",
    "0x4000000",
    "0x8000000",
  ]);

  const longer = await made(SYNTH.find((c) => c.name === "synth-pe32plus-longer")!);
  assert.equal(longer.coverage, "partial");
  assert.deepStrictEqual(longer.limitations, [
    "the load configuration is 352 bytes; the last 32 are newer than the fields read here",
  ]);
  const whole = await made({ guardFlags: 0x500 });
  assert.equal(whole.coverage, "complete");
  assert.deepStrictEqual(longer.data.loadConfig.fields, whole.data.loadConfig.fields, "nothing is made up after 0x140");
  const longer32 = await made({ plus: false, size: 0xc4 });
  assert.deepStrictEqual(longer32.limitations, [
    "the load configuration is 196 bytes; the last 4 are newer than the fields read here",
  ]);

  // the Size ends inside the last field: that field is left out, the one before it is not
  const inside = (await made({ size: 0x13c })).data.loadConfig.fields;
  assert.equal(inside.GuardMemcpyFunctionPointer, undefined);
  assert.equal(inside.CastGuardOsDeterminedFailureMode, "0xFFDAB5906B4621FC");
  // the file ends inside a field: the same, and the result is partial
  const cut = await made({}, (b) => b.subarray(0, 0x200 + 0x11c));
  assert.equal(cut.coverage, "partial");
  assert.match(cut.limitations.join(" "), /the load configuration runs past the end of the file/);
  assert.equal(cut.data.loadConfig.fields.GuardXFGCheckFunctionPointer, undefined);
  assert.equal(cut.data.loadConfig.fields.GuardEHContinuationCount, "0x5");
  // a Size past the end of the file and past the fields read here: both are said
  const both = await made({}, (b) => {
    b.writeUInt32LE(0xffffffff, 0x200);
    return b;
  });
  assert.equal(both.coverage, "partial");
  assert.deepStrictEqual(both.limitations, [
    "the load configuration runs past the end of the file; its fields there could not be read",
    "the load configuration is 4294967295 bytes; the last 4294966975 are newer than the fields read here",
  ]);
});

test("[+rea.tool/inspect_pe_load_config] the load configuration of the real MSVC-built DLLs equals llvm-readobj's", {
  skip,
}, async () => {
  const dir = corpusDir();
  const files = fetchCorpus(dir);
  let withConfig = 0;
  for (const f of files) {
    const k = FACTS[f.key];
    if (!k) continue;
    const ws = mkdtempSync(join(tmpdir(), "reax-pe-ws-"));
    try {
      cpSync(localPath(dir, f), join(ws, basename(f.path)));
      const r = await runOperation("inventory.pe", { path: basename(f.path) }, { workspace: ws });
      same(r.data, k, f.key);
      if (k.loadConfig) withConfig++;
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }
  assert.ok(withConfig >= 3, `${withConfig} real load configurations compared`);
  assert.ok(loadManifest().packages.length > 0);
});

test("[-rea.tool/inspect_pe_load_config] a non-PE file is refused; a directory that points outside the file, or a structure cut short, is reported not invented", async () => {
  await assert.rejects(runOperation("inventory.pe", { path: "hello-aarch64-macos-s" }, { workspace: BIN }), refused);
  const dir = mkdtempSync(join(tmpdir(), "reax-pe-"));
  try {
    const orig = readFileSync(join(BIN, "hello-x86_64-windows-gnu-s.exe"));
    const pe = orig.readUInt32LE(0x3c);
    const dirEntry = pe + 24 + 112 + 80; // data directory 10: the load configuration
    // 1. an RVA that maps to no file bytes
    const a = Buffer.from(orig);
    a.writeUInt32LE(0x7fff0000, dirEntry);
    a.writeUInt32LE(0x40, dirEntry + 4);
    writeFileSync(join(dir, "outside.exe"), a);
    const r1 = await runOperation("inventory.pe", { path: "outside.exe" }, { workspace: dir });
    assert.equal((r1.data as Any).loadConfig, null);
    assert.equal(r1.coverage, "partial");
    assert.match(r1.limitations.join(" "), /maps to no bytes/);
    // 2. a structure whose own Size stops before the guard fields: nothing past Size is read
    const b = Buffer.from(orig);
    const text = orig.indexOf(Buffer.from(".rdata\0\0"));
    assert.ok(text > 0);
    const rdataRva = b.readUInt32LE(text + 12);
    const rdataOff = b.readUInt32LE(text + 20);
    b.writeUInt32LE(rdataRva, dirEntry);
    b.writeUInt32LE(0x40, dirEntry + 4);
    b.fill(0xff, rdataOff, rdataOff + 0x100);
    b.writeUInt32LE(0x40, rdataOff);
    writeFileSync(join(dir, "short.exe"), b);
    const r2 = await runOperation("inventory.pe", { path: "short.exe" }, { workspace: dir });
    const lc = (r2.data as Any).loadConfig;
    assert.equal(lc.size, 0x40);
    assert.equal(lc.fields.SecurityCookie, undefined, "a field past Size is not read");
    assert.equal(lc.fields.DeCommitFreeBlockThreshold, "0xFFFFFFFFFFFFFFFF");
    assert.deepStrictEqual(lc.guardFlags, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
