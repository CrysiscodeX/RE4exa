import assert from "node:assert/strict";
import { test } from "node:test";
import { isCoreError } from "../src/errors.ts";
import { findingKey } from "../src/evidence/record.ts";
import { elfInfo, parseElf } from "../src/probes/builtin/elf.ts";
import { machoInfo, parseMachO } from "../src/probes/builtin/macho.ts";
import { parsePe, peInfo } from "../src/probes/builtin/pe.ts";
import { parseWasm, wasmInfo } from "../src/probes/builtin/wasm.ts";
import { makeElf64, makeFat, makeMachO, makePe64, makeWasm } from "../src/testing/gen.ts";
import { runOn } from "../src/testing/harness.ts";

test("elf.info: class, machine, type, interpreter, NEEDED, SONAME, RUNPATH, dynamic symbols", async () => {
  const b = makeElf64({
    needed: ["libssl.so.3", "libc.so.6"],
    soname: "libx.so.1",
    runpath: "$ORIGIN/lib",
    exports: ["a_fn", "b_fn"],
    imports: ["puts", "malloc"],
  });
  const i = parseElf(b);
  assert.equal(i.bits, 64);
  assert.equal(i.endian, "little");
  assert.equal(i.machine, "x86-64");
  assert.equal(i.type, "pie");
  assert.equal(i.interpreter, "/lib64/ld-linux-x86-64.so.2");
  assert.deepEqual(i.needed, ["libssl.so.3", "libc.so.6"]);
  assert.equal(i.soname, "libx.so.1");
  assert.equal(i.runpath, "$ORIGIN/lib");
  assert.deepEqual(i.exports, { count: 2, first: ["a_fn", "b_fn"] });
  assert.deepEqual(i.imports, { count: 2, first: ["puts", "malloc"] });
  assert.ok(i.sections.includes(".dynamic"));
  const out = await runOn(elfInfo, b, "x.so");
  assert.deepEqual(
    out.findings?.map((f) => f.key),
    ["libc.so.6", "libssl.so.3"].map((lib) => findingKey("native.lib", { lib })),
  );
  assert.equal(out.findings?.[0]?.class, "native.lib");
});

test("elf.info: shared object without interpreter, Go and Rust section markers", () => {
  const so = parseElf(makeElf64({ needed: ["libuv.so.1"], interp: null }));
  assert.equal(so.type, "dyn");
  assert.equal(so.interpreter, null);
  const go = parseElf(makeElf64({ extraSections: [".go.buildinfo", ".dep-v0"] }));
  assert.deepEqual(go.markers, ["go-buildinfo", "rust-cargo-auditable"]);
});

test("elf.info: header-only and garbage input fail with probe_failed, never a raw error", () => {
  const b = makeElf64();
  for (const cut of [4, 16, 40, 63, 64, 200]) {
    try {
      parseElf(b.subarray(0, cut));
    } catch (e) {
      assert.ok(isCoreError(e, "probe_failed"), `cut ${cut}: ${e}`);
    }
  }
  assert.throws(
    () => parseElf(new Uint8Array(10)),
    (e) => isCoreError(e, "probe_failed"),
  );
});

test("pe.info: machine, subsystem, timestamp, imports with functions, exports, kind", async () => {
  const exe = parsePe(
    makePe64({
      imports: { "KERNEL32.dll": ["CreateFileW", "ReadFile"], "WS2_32.dll": ["connect"] },
      timestamp: 0x60000000,
      subsystem: 2,
    }),
  );
  assert.equal(exe.machine, "amd64");
  assert.equal(exe.bits, 64);
  assert.equal(exe.kind, "exe");
  assert.equal(exe.subsystem, "windows-gui");
  assert.equal(exe.timestamp, 0x60000000);
  assert.equal(exe.timestampIso, "2021-01-14T08:25:36.000Z");
  assert.deepEqual(exe.imports, [
    { dll: "KERNEL32.dll", functions: ["CreateFileW", "ReadFile"] },
    { dll: "WS2_32.dll", functions: ["connect"] },
  ]);
  assert.deepEqual(exe.sections, [".text", ".idata"]);
  const dll = parsePe(makePe64({ dll: true, exports: ["Zed", "Alpha"], dllName: "x.dll", clr: true }));
  assert.equal(dll.kind, "dll");
  assert.deepEqual(dll.exports, { dll: "x.dll", count: 2, names: ["Alpha", "Zed"] });
  assert.deepEqual(dll.markers, ["dotnet-clr"]);
  const out = await runOn(peInfo, makePe64({ imports: { "ADVAPI32.dll": ["RegOpenKeyW"] } }), "a.exe");
  assert.deepEqual(out.findings?.[0], {
    key: findingKey("native.lib", { lib: "advapi32.dll" }),
    class: "native.lib",
    label: "advapi32.dll",
  });
});

test("pe.info: a bad optional header magic or a missing PE signature is probe_failed", () => {
  const b = makePe64();
  const bad = Uint8Array.from(b);
  bad[0x58] = 0x99;
  assert.throws(
    () => parsePe(bad),
    (e) => isCoreError(e, "probe_failed"),
  );
  const nosig = Uint8Array.from(b);
  nosig[0x40] = 0;
  assert.throws(
    () => parsePe(nosig),
    (e) => isCoreError(e, "probe_failed"),
  );
});

test("macho.info: thin 64-bit with dylibs, weak dylib, rpath, id, code signature, build version", async () => {
  const b = makeMachO({
    dylibs: ["/usr/lib/libSystem.B.dylib", "@rpath/libfoo.dylib"],
    weak: ["/usr/lib/libweak.dylib"],
    rpaths: ["@executable_path/../Frameworks"],
    id: "@rpath/libself.dylib",
    codeSignature: true,
    sections: ["__text", "__go_buildinfo"],
  });
  const m = parseMachO(b);
  assert.equal(m.fat, false);
  const s = m.slices[0]!;
  assert.equal(s.cpu, "x86_64");
  assert.equal(s.filetype, "dylib");
  assert.equal(s.id, "@rpath/libself.dylib");
  assert.deepEqual(
    s.dylibs.map((d) => [d.name, d.kind]),
    [
      ["/usr/lib/libSystem.B.dylib", "load"],
      ["@rpath/libfoo.dylib", "load"],
      ["/usr/lib/libweak.dylib", "weak"],
    ],
  );
  assert.equal(s.dylibs[0]!.current, "1300.0.0");
  assert.deepEqual(s.rpaths, ["@executable_path/../Frameworks"]);
  assert.equal(s.codeSignature, true);
  assert.equal(s.platform, "macos");
  assert.equal(s.minOs, "11.0.0");
  assert.deepEqual(s.markers, ["go-buildinfo"]);
  const out = await runOn(machoInfo, b, "lib.dylib");
  assert.equal(out.findings?.length, 3);
});

test("macho.info: 32-bit and big-endian thin files, and fat binaries with per-slice errors", () => {
  for (const [bits, le, cpu] of [
    [32, true, "x86"],
    [32, false, "ppc"],
    [64, false, "x86_64"],
  ] as const) {
    const s = parseMachO(makeMachO({ bits, le, cpu, dylibs: ["/usr/lib/libc.dylib"] })).slices[0]!;
    assert.equal(s.bits, bits);
    assert.equal(s.endian, le ? "little" : "big");
    assert.equal(s.cpu, cpu);
    assert.deepEqual(
      s.dylibs.map((d) => d.name),
      ["/usr/lib/libc.dylib"],
    );
  }
  const a = makeMachO({ dylibs: ["/usr/lib/libA.dylib"] });
  const b = makeMachO({ cpu: "arm64", dylibs: ["/usr/lib/libB.dylib"] });
  const fat = makeFat([
    { cpu: "x86_64", bytes: a },
    { cpu: "arm64", bytes: b },
  ]);
  const m = parseMachO(fat);
  assert.equal(m.fat, true);
  assert.deepEqual(
    m.slices.map((s) => [s.cpu, s.dylibs[0]?.name]),
    [
      ["x86_64", "/usr/lib/libA.dylib"],
      ["arm64", "/usr/lib/libB.dylib"],
    ],
  );
  // corrupt the second slice's magic: the first still parses, the second reports an error
  const broken = Uint8Array.from(fat);
  const off = new DataView(broken.buffer).getUint32(8 + 20 + 8, false);
  broken[off] = 0;
  const mb = parseMachO(broken);
  assert.equal(mb.slices[0]!.error, undefined);
  assert.match(mb.slices[1]!.error ?? "", /not a Mach-O/);
});

/** A copy of a Mach-O file with another CPU subtype in its header. */
function withSubtype(b: Uint8Array, subtype: number, le = true): Uint8Array {
  const out = Uint8Array.from(b);
  new DataView(out.buffer).setUint32(8, subtype, le);
  return out;
}

test("macho.info: the CPU subtype without its flags tells arm64e from arm64 and x86_64h from x86_64", async () => {
  for (const [cpu, subtype, name] of [
    ["arm64", 0, "arm64"],
    ["arm64", 1, "arm64"],
    ["arm64", 2, "arm64e"],
    ["arm64", 0x80000002, "arm64e"],
    ["arm64", 8, "arm64"],
    ["x86_64", 3, "x86_64"],
    ["x86_64", 0x80000003, "x86_64"],
    ["x86_64", 8, "x86_64h"],
    ["x86_64", 0x80000008, "x86_64h"],
    ["x86_64", 2, "x86_64"],
    ["x86", 8, "x86"],
  ] as const) {
    const bits = cpu === "x86" ? 32 : 64;
    assert.equal(parseMachO(withSubtype(makeMachO({ cpu, bits }), subtype)).slices[0]!.cpu, name, `${cpu} ${subtype}`);
  }
  const swapped = withSubtype(makeMachO({ cpu: "arm64", le: false }), 2, false);
  assert.equal(parseMachO(swapped).slices[0]!.cpu, "arm64e", "a big-endian header");

  // the second table entry says arm64e, its slice's header plain arm64; the third slice has no header
  const arm = makeMachO({ cpu: "arm64" });
  const fat = makeFat([
    { cpu: "arm64", bytes: withSubtype(arm, 2) },
    { cpu: "arm64", bytes: arm },
    { cpu: "arm64", bytes: arm },
  ]);
  const d = new DataView(fat.buffer);
  for (const i of [1, 2]) d.setUint32(8 + i * 20 + 4, 0x80000002, false);
  d.setUint32(d.getUint32(8 + 2 * 20 + 8, false), 0, false);
  const r = await runOn(machoInfo, fat, "libthree.dylib");
  assert.deepEqual(
    (r.result as unknown as { slices: { cpu: string }[] }).slices.map((s) => s.cpu),
    ["arm64e", "arm64", "arm64e"],
  );
  assert.ok(r.limitations?.includes("slice arm64e: not a Mach-O file"), r.limitations?.join("\n"));
});

test("wasm.info: sections, imports and exports; components and bad sections are probe_failed", async () => {
  const w = parseWasm(
    makeWasm({
      imports: [
        { module: "env", name: "log" },
        { module: "wasi_snapshot_preview1", name: "fd_write" },
      ],
      exports: ["run", "init"],
    }),
  );
  assert.equal(w.version, 1);
  assert.deepEqual(w.imports, [
    { module: "env", name: "log", kind: "func" },
    { module: "wasi_snapshot_preview1", name: "fd_write", kind: "func" },
  ]);
  assert.deepEqual(w.exports, [
    { name: "run", kind: "func" },
    { name: "init", kind: "func" },
    { name: "memory", kind: "memory" },
  ]);
  assert.deepEqual(w.customSections, ["producers"]);
  assert.deepEqual(
    w.sections.map((s) => s.name),
    ["type", "import", "function", "memory", "export", "code", "custom"],
  );
  const out = await runOn(wasmInfo, makeWasm(), "m.wasm");
  assert.equal(out.findings?.[0]?.class, "wasm.import");
  const comp = Uint8Array.from([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0]);
  assert.throws(
    () => parseWasm(comp),
    (e) => isCoreError(e, "probe_failed"),
  );
  const trunc = makeWasm().subarray(0, 20);
  assert.throws(
    () => parseWasm(trunc),
    (e) => isCoreError(e, "probe_failed"),
  );
});

/** V8's reader of modules, which shares no code with parseWasm. The type libraries in use here do not declare it. */
interface V8Wasm {
  validate(b: Uint8Array): boolean;
  Module: { new (b: Uint8Array): object; imports(m: object): { module: string; name: string; kind: string }[] };
}
const V8 = (globalThis as unknown as { WebAssembly: V8Wasm }).WebAssembly;
const uleb = (v: number): number[] => (v < 0x80 ? [v] : [(v & 0x7f) | 0x80, ...uleb(v >>> 7)]);
const wasmName = (s: string) => [...uleb(Buffer.byteLength(s)), ...Buffer.from(s)];
/** A module with a function type and a struct type whose import section says `count` and holds an import from "m" for
 * each of `types` (its kind and type), named by its place, and then `after`. */
function importing(types: number[][], count = types.length, after: number[] = []): Uint8Array {
  const body = [...uleb(count), ...types.flatMap((t, i) => [1, 0x6d, ...wasmName(`${i}`), ...t]), ...after];
  const section = [2, ...uleb(body.length), ...body];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 2, 0x60, 0, 0, 0x5f, 0, ...section]);
}
/** The abstract heap types, exn to noexn. */
const HEAP = Array.from({ length: 12 }, (_, i) => 0x69 + i);

test("wasm.info: every form an import's type has in the core specification 3.0 is read, as V8 reads it", () => {
  const most = [...Array(9).fill(0xff), 1]; // 2^64 - 1
  const limits = [
    [0, 1],
    [1, 1, 2],
    [4, 1],
    [5, 1, 0x80, 1],
  ];
  const forms = [
    [0, 0],
    [0, 0x80, 0x80, 0x80, 0x80, 0], // the same index in 5 bytes
    ...[0x7f, 0x7e, 0x7d, 0x7c, 0x7b, ...HEAP].flatMap((t) => [0, 1].map((mutable) => [3, t, mutable])),
    ...[0, 1, ...HEAP].flatMap((h) => [0x63, 0x64].map((ref) => [3, ref, h, 0])),
    [3, 0x64, 0x81, 0x80, 0x80, 0x80, 0, 0], // type 1 in 5 bytes
    ...HEAP.map((t) => [1, t, 0, 1]),
    ...[...limits, [5, 1, ...most]].map((l) => [1, 0x63, 0, ...l]),
    ...[...limits, [3, 1, 2], [7, 1, 2]].map((l) => [2, ...l]),
    [4, 0, 0],
    [0, 0],
  ];
  const b = importing(forms);
  assert.ok(V8.validate(b));
  const kind = (k: string) => (k === "function" ? "func" : k);
  const v8 = (x: Uint8Array) => V8.Module.imports(new V8.Module(x)).map((i) => ({ ...i, kind: kind(i.kind) }));
  const { imports } = parseWasm(b);
  assert.deepEqual(imports, v8(b));
  assert.deepEqual([...new Set(imports.map((i) => i.kind))].sort(), ["func", "global", "memory", "table", "tag"]);
  // V8 wants a maximum on a shared memory and takes no shared table, and here no type 5 or 1000000
  const others: [string, ...number[]][] = [
    ["memory", 2, 2, 1],
    ["memory", 2, 6, 1],
    ["table", 1, 0x70, 2, 1],
    ["table", 1, 0x70, 3, 1, 2],
    ["table", 1, 0x70, 6, 1],
    ["table", 1, 0x70, 7, 1, 2],
    ["table", 1, 0x63, 5, 5, 0, ...most],
    ["global", 3, 0x63, 0xc0, 0x84, 0x3d, 0],
    ["global", 3, 0x64, 0xff, 0xff, 0xff, 0xff, 0x0f, 0], // 2^32 - 1, the last index
    ["func", 0, 0],
  ];
  assert.deepEqual(
    parseWasm(importing(others.map(([, ...type]) => type as number[]))).imports.map((i) => i.kind),
    others.map(([k]) => k),
  );
  // a name can be longer than 65,536 bytes, and can start with U+FEFF
  const names = ["x".repeat(70_000), "\ufeff", "\ufeffx"];
  const body = [...uleb(3), ...names.flatMap((n) => [1, 0x6d, ...wasmName(n), 0, 0])];
  const named = Uint8Array.from([...importing([]).subarray(0, 16), 2, ...uleb(body.length), ...body]);
  const read = parseWasm(named).imports;
  assert.deepEqual(read, v8(named));
  assert.deepEqual(
    read.map((i) => i.name),
    names,
  );
});

test("wasm.info: an import of an unknown encoding, and bytes after the last import, are probe_failed", () => {
  const good = [0, 0];
  const refuses = (b: Uint8Array, why: string) =>
    assert.throws(
      () => parseWasm(b),
      (e) => isCoreError(e, "probe_failed") && (e.detail as { reason: string }).reason === `wasm: ${why}`,
      why,
    );
  for (const [type, why] of [
    [[3, 0x40, 0], "unknown value type 0x40"],
    [[3, 0x68, 0], "unknown value type 0x68"],
    [[3, 0x75, 0], "unknown value type 0x75"],
    [[3, 0x05, 0], "unknown value type 0x05"],
    [[1, 0x7f, 0, 1], "unknown reference type 0x7f"],
    [[3, 0x64, 0x40, 0], "unknown heap type 0x40"],
    [[3, 0x63, 0x62, 0], "unknown heap type 0x62"],
    [[1, 0x64, 0x65, 0, 1], "unknown heap type 0x65"],
    [[3, 0x64, 0x64, 0x70, 0], "unknown heap type 0x64"],
    [[3, 0x64, 0x80, 0x80, 0x80, 0x80, 0x80, 0, 0], "unknown heap type 0x8080808080"], // 6 bytes
    [[3, 0x64, 0x80, 0x80, 0x80, 0x80, 0x10, 0], "unknown heap type 0x8080808010"], // negative in 33 bits
    [[3, 0x64, 0x80, 0x40, 0], "unknown heap type 0x8040"],
    [[2, 8, 1], "unknown limits flags 0x08"],
    [[2, 0x80, 0, 1], "unknown limits flags 0x80"],
    [[3, 0x7f, 2], "unknown global mutability 0x02"],
    [[4, 1, 0], "unknown tag attribute 0x01"],
    [[5, 0], "unknown import kind 5"],
    [[0, 0x80, 0x80, 0x80, 0x80, 0x80, 0], "LEB128 too long"],
  ] as [number[], string][]) {
    const b = importing([good, type, good]);
    assert.equal(V8.validate(b), false, why);
    refuses(b, why);
  }
  // the end of the section inside a type, though another section follows it
  for (const cut of [[3], [3, 0x7f], [3, 0x64], [3, 0x64, 0x80], [1, 0x70, 1, 1], [2], [4, 0], [0, 0x80]])
    refuses(Uint8Array.from([...importing([good, cut]), 3, 1, 0]), "read past section end");
  refuses(importing([good], 2), "read past section end");
  const more = importing([good, good], 2, [0]);
  assert.equal(V8.validate(more), false);
  refuses(more, "the import section has 1 bytes after its last import");
  refuses(importing([good, good], 1), "the import section has 6 bytes after its last import");
  // at its limit of 1,000,000 imports the reader stops: what follows is no error, and the count says that they are more
  const many = (n: number, listed: number) => {
    const body = Buffer.concat([Buffer.from(uleb(listed)), Buffer.alloc(n * 4)]); // functions "" from ""
    return Buffer.concat([importing([]).subarray(0, 16), Buffer.from([2, ...uleb(body.length)]), body]);
  };
  assert.deepEqual(parseWasm(many(1_000_001, 1_000_001), 1).declared, { imports: 1_000_001 });
  assert.deepEqual(parseWasm(many(1_000_000, 1_000_000), 1).modules, [""]);
  refuses(many(1_000_001, 1_000_000), "the import section has 4 bytes after its last import");
});

/** Appends `extra` to a makePe64 file without exports, inside its last section; `at` is its RVA. */
function growPe(b: Uint8Array, extra: (at: number) => Buffer): Buffer {
  const at = 0x2000 + b.length - 0x400; // .idata: RVA 0x2000, file offset 0x400
  const out = Buffer.concat([b, extra(at)]);
  const header = 0x44 + 20 + 240 + 40;
  out.writeUInt32LE(out.length - 0x400, header + 8);
  out.writeUInt32LE(out.length - 0x400, header + 16);
  return out;
}
const PE_DIRS = 0x44 + 20 + 112;

test("elf.info: many sections, libraries and long names are read whole; a limit reached is in the notes", async () => {
  const long = "n".repeat(4096);
  const whole = parseElf(
    makeElf64({
      extraSections: [...Array.from({ length: 5000 }, (_, i) => `.x${i}`), ".rustc"],
      needed: Array.from({ length: 5000 }, (_, i) => `lib${i}.so`),
      exports: [long],
    }),
  );
  assert.deepEqual(whole.notes, []);
  assert.deepEqual([whole.needed.length, whole.markers, whole.exports.first], [5000, ["rust"], [long]]);

  const many = makeElf64({ extraSections: Array.from({ length: 65_290 }, () => ".x") });
  assert.match(parseElf(many).notes.join(), /symbols may be missing: 65297 section headers/);
  const listed = await runOn(elfInfo, many, "a.so");
  assert.match(listed.limitations!.join(), /at most 128 section names are listed/);
  const libs = parseElf(makeElf64({ needed: Array.from({ length: 9000 }, (_, i) => `lib${i}`) }));
  assert.match(libs.notes.join(), /library names may be missing: 9005 dynamic section entries/);
  const cut = parseElf(makeElf64({ exports: [`${long}n`], needed: [`${long}m`] }));
  assert.deepEqual([cut.exports.first, cut.needed], [[long], [long]]);
  assert.match(cut.notes.join(), /1 library names .* cut.*the names of 1 dynamic symbols are cut/);

  // 1,100 program headers: the table is moved to the end and padded with empty entries
  const b = makeElf64();
  const heads = Buffer.concat([b, b.subarray(64, 64 + 3 * 56), new Uint8Array(1097 * 56)]);
  heads.writeBigUInt64LE(BigInt(b.length), 32);
  heads.writeUInt16LE(1100, 56);
  const h = parseElf(heads);
  assert.deepEqual(h.needed, ["libc.so.6"]);
  assert.match(h.notes.join(), /library names may be missing: 1100 program headers/);
});

test("elf.info: a million symbols are counted; symbols that share a long name or have none do not multiply or vanish", () => {
  const b = makeElf64({ exports: ["e".repeat(4000)], imports: [] });
  const view = Buffer.from(b);
  const header = Number(view.readBigUInt64LE(40)) + 3 * 64; // .dynsym
  const symbol = view.subarray(Number(view.readBigUInt64LE(header + 24)) + 24).subarray(0, 24);
  const withTable = (n: number, entry: Uint8Array) => {
    const out = Buffer.concat([b, Buffer.alloc(n * 24, entry)]);
    out.writeBigUInt64LE(BigInt(b.length), header + 24);
    out.writeBigUInt64LE(BigInt(n * 24), header + 32);
    return out;
  };
  assert.match(parseElf(withTable(1_000_001, new Uint8Array(24))).notes.join(), /1000001 dynamic symbols, of which/);
  const file = withTable(50_000, symbol);
  const shared = parseElf(file);
  assert.equal(shared.exports.count, 49_999);
  assert.ok(shared.exports.first.reduce((a, s) => a + s.length, 0) <= file.length + 16 * 1024 * 1024);
  assert.match(shared.notes.join(), /the names of \d+ dynamic symbols are cut to 4096 bytes or missing/);
  const outside = Buffer.from(symbol);
  outside.writeUInt32LE(0x7fffffff, 0);
  assert.match(parseElf(withTable(3, outside)).notes.join(), /2 dynamic symbols have a name outside the string table/);
});

test("pe.info: every import is read up to the limits; a limit reached is in the notes", () => {
  const names = (n: number, name = "f") => Array.from({ length: n }, (_, i) => `${name}${i}`);
  const functions = parsePe(makePe64({ imports: { "a.dll": [...names(5000), "x".repeat(4096)] } }));
  assert.deepEqual([functions.imports[0]!.functions.length, functions.notes], [5001, []]);
  assert.equal(functions.imports[0]!.functions[5000]!.length, 4096);
  const dlls = parsePe(makePe64({ imports: Object.fromEntries(names(600).map((d) => [d, ["f"]])) }));
  assert.deepEqual([dlls.imports.length, dlls.notes], [600, []]);

  const all = parsePe(makePe64({ imports: { "a.dll": names(100_001) } }));
  assert.equal(all.imports[0]!.functions.length, 100_000);
  assert.match(all.notes.join(), /import function cap reached/);
  const most = parsePe(makePe64({ imports: Object.fromEntries(names(4097).map((d) => [d, ["f"]])) }));
  assert.equal(most.imports.length, 4096);
  assert.match(most.notes.join(), /import directory: more than 4096 DLLs/);
  const long = parsePe(makePe64({ imports: { ["d".repeat(257)]: ["x".repeat(4097)] } }));
  assert.match(long.notes.join(), /import names: 2 are cut/);
  const exp = parsePe(makePe64({ imports: { "a.dll": ["f"] }, exports: ["y".repeat(4097)] }));
  assert.match(exp.notes.join(), /^export names: 1 are cut/);

  // delay loading: descriptors that name one DLL, then the zero descriptor
  const delayed = (n: number) => {
    const b = growPe(makePe64(), (at) => {
      const t = Buffer.alloc((n + 1) * 32 + 8);
      for (let i = 0; i < n; i++) {
        t.writeUInt32LE(1, i * 32);
        t.writeUInt32LE(at + (n + 1) * 32, i * 32 + 4);
      }
      t.write("d.dll", (n + 1) * 32);
      return t;
    });
    b.writeUInt32LE(0x2000 + makePe64().length - 0x400, PE_DIRS + 13 * 8);
    return parsePe(b);
  };
  assert.deepEqual([delayed(300).imports.length, delayed(300).notes], [301, []]);
  assert.match(delayed(4097).notes.join(), /import directory for delay loading: more than 4096 DLLs/);

  const b = Buffer.concat([makePe64(), Buffer.alloc(97 * 40)]);
  b.writeUInt16LE(97, 0x46);
  assert.match(parsePe(b).notes.join(), /exports and imports may be missing: 97 sections/);
});

/** A thin arm64 Mach-O file with one load command, whose data starts at 32 + `size`. */
function machoWith(cmd: number, size: number, fields: number[], data: Buffer): Buffer {
  const h = Buffer.alloc(32 + size);
  [0xfeedfacf, 0x100000c, 0, 6, 1, size, 0, 0, cmd, size, ...fields].forEach((v, i) => {
    h.writeUInt32LE(v >>> 0, i * 4);
  });
  return Buffer.concat([h, data]);
}
const total = (names: string[]) => names.reduce((a, s) => a + s.length, 0);
const ROOM = 16 * 1024 * 1024;
const uleb3 = (v: number) => [(v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, (v >> 14) & 0x7f];
/** A trie node with no name and `n` edges, each labelled with one byte. */
const trieNode = (n: number, child: (i: number) => number) =>
  Buffer.from([0, n, ...Array.from({ length: n }, (_, i) => [i + 1, 0, ...uleb3(child(i))]).flat()]);

/** An exports trie of 200 * 200 names of 4,002 characters, in about 330 kB. */
function deepTrie(): Buffer {
  const n = 200;
  const root = 2 + 4000 + 1 + 3;
  const node = 2 + n * 5;
  const leaves = root + node + n * node;
  return Buffer.concat([
    Buffer.from([0, 1]),
    Buffer.alloc(4000, 0x61),
    Buffer.from([0, ...uleb3(root)]),
    trieNode(n, (i) => root + node + i * node),
    ...Array.from({ length: n }, (_, a) => trieNode(n, (i) => leaves + (a * n + i) * 3)),
    Buffer.alloc(n * n * 3, Buffer.from([1, 0, 0])),
  ]);
}

test("macho.info: a common symbol is no import, and each platform and file type has its name", () => {
  // nlist entries as mach-o/nlist.h lays them out: string offset, type, section, description, value
  const entry = (name: number, type: number, low = 0, high = 0) => {
    const e = Buffer.alloc(16);
    [name, type, low, high].forEach((v, i) => {
      e.writeUInt32LE(v, i * 4);
    });
    return e;
  };
  const entries = [
    entry(1, 0x01), // undefined
    entry(4, 0x0d), // undefined, in a prebound file
    entry(7, 0x01, 16), // common
    entry(7, 0x01, 0, 1), // common, 4 GiB
    entry(7, 0x01, 0xffffffff, 0xffffffff), // common, more than a number holds
    entry(7, 0x11, 16), // common, private: other files do not see it
    entry(7, 0x00, 16), // not external
    entry(7, 0x0f, 0), // defined, at address 0
  ];
  const at = 56 + entries.length * 16;
  const strings = Buffer.from("\0_a\0_b\0_c\0");
  const file = machoWith(2, 24, [56, entries.length, at, strings.length], Buffer.concat([...entries, strings]));
  const s = parseMachO(file).slices[0]!;
  assert.deepEqual(s.imports, { count: 2, names: ["_a", "_b"], complete: true });
  // no exports trie: they are counted, but not named, and that is a limit of this list, not a part left unread
  assert.deepEqual(s.exports, { count: 4, names: [], complete: false });
  const cut = "4 external symbols are defined, but without an exports trie are not listed";
  assert.deepEqual([s.notes, s.cuts, s.incomplete], [undefined, [cut], ["exports"]]);

  const platform = (cmd: number, ...fields: number[]) =>
    parseMachO(machoWith(cmd, 8 + fields.length * 4, fields, Buffer.alloc(0))).slices[0]!.platform;
  for (const [value, name] of [
    [0, "unknown"],
    [8, "tvos-simulator"],
    [9, "watchos-simulator"],
    [10, "driverkit"],
    [12, "visionos-simulator"],
    [14, "sepos"],
    [24, "visionos-exclavekit"],
    [0xffffffff, "any"],
    [25, "25"],
  ] as const)
    assert.equal(platform(0x32, value, 0xc0000, 0xc0000, 0), name);
  // LC_VERSION_MIN_MACOSX, _IPHONEOS, _TVOS and _WATCHOS
  assert.deepEqual(
    [0x24, 0x25, 0x2f, 0x30].map((cmd) => platform(cmd, 0xc0000, 0xc0000)),
    ["macos", "ios", "tvos", "watchos"],
  );
  const type = (filetype: number) => {
    const b = machoWith(0x32, 24, [1, 0, 0, 0], Buffer.alloc(0));
    b.writeUInt32LE(filetype, 12);
    return parseMachO(b).slices[0]!.filetype;
  };
  assert.deepEqual([13, 14, 15].map(type), ["gpu-execute", "gpu-dylib", "15"]);
});

test("macho.info: names that share bytes stay within the file's size plus 16 MiB, for all slices together", async () => {
  const trie = deepTrie();
  const one = machoWith(0x80000033, 16, [48, trie.length], trie);
  const exports = parseMachO(one).slices[0]!;
  assert.ok(total(exports.exports.names) <= one.length + ROOM, `${total(exports.exports.names)}`);
  assert.equal(exports.exports.complete, false);
  assert.match(exports.notes!.join(), /export and import names stop here/);
  const probe = await runOn(machoInfo, one, "a.dylib");
  assert.match(probe.limitations!.join(), /slice arm64: export and import names stop here/);

  // 30,000 undefined symbols that share one name of 4,000 bytes
  const n = 30_000;
  const nlist = Buffer.alloc(16);
  nlist.writeUInt32LE(1, 0);
  nlist[4] = 1;
  const nul = Buffer.alloc(1);
  const table = Buffer.concat([Buffer.alloc(n * 16, nlist), nul, Buffer.alloc(4000, 0x62), nul]);
  const two = machoWith(2, 24, [56, n, 56 + n * 16, 4002], table);
  const imports = parseMachO(two).slices[0]!;
  assert.ok(total(imports.imports.names) <= two.length + ROOM);
  assert.equal(imports.imports.complete, false);

  const fat = makeFat(Array.from({ length: 8 }, () => ({ cpu: "arm64" as const, bytes: one })));
  const kept = parseMachO(fat).slices.reduce((a, s) => a + total(s.exports.names), 0);
  assert.ok(kept <= fat.length + ROOM, `${kept}`);

  // a segment with more sections than the old limit is read whole
  const small = parseMachO(
    makeMachO({ sections: [...Array.from({ length: 600 }, (_, i) => `s${i}`), "__go_buildinfo"] }),
  );
  assert.deepEqual([small.slices[0]!.markers, small.slices[0]!.notes], [["go-buildinfo"], undefined]);
});

test("macho.info: a label that is too long costs its own export the rest of its name, and no other export", () => {
  const cases: [labels: string[], names: string[], cut: number][] = [
    [["a".repeat(5000), "_b", "_c"], ["_b", "_c", "a".repeat(4096)], 1],
    [["_b", "a".repeat(4097), "_c", "d".repeat(9000)], ["_b", "_c", "a".repeat(4096), "d".repeat(4096)], 2],
    [["a".repeat(4096), "_b"], ["_b", "a".repeat(4096)], 0],
    // the 4,096th byte is the first of a character's two
    [[`${"a".repeat(4095)}\u00e9`, "_b"], ["_b", "a".repeat(4095)], 1],
  ];
  for (const [labels, names, cut] of cases) {
    const leaves = 2 + labels.reduce((n, l) => n + Buffer.byteLength(l) + 4, 0);
    const trie = Buffer.concat([
      Buffer.from([0, labels.length]),
      ...labels.flatMap((l, i) => [Buffer.from(`${l}\0`), Buffer.from(uleb3(leaves + i * 3))]),
      Buffer.alloc(labels.length * 3, Buffer.from([1, 0, 0])),
    ]);
    const { exports, notes } = parseMachO(machoWith(0x80000033, 16, [48, trie.length], trie)).slices[0]!;
    assert.deepEqual(exports, { count: labels.length, complete: cut === 0, names });
    const said = (notes ?? []).filter((n) => /exports/.test(n));
    assert.deepEqual(said, cut ? [`the names of ${cut} exports are cut: they are longer than 4096 bytes`] : []);
  }
});

test("macho.info: trie nodes that start inside one another's labels are read within a bound", () => {
  // 200 * 250 edges lead into one run of 200,000 bytes: each node there reads a label from the run
  const groups = 200;
  const edges = 250;
  const first = 2 + groups * 5;
  const node = 2 + edges * 5;
  const run = first + groups * node;
  const trie = Buffer.concat([
    trieNode(groups, (i) => first + i * node),
    ...Array.from({ length: groups }, (_, g) => trieNode(edges, (i) => run + g * edges + i)),
    Buffer.alloc(200_000, 0x01),
    Buffer.alloc(4),
  ]);
  const start = performance.now();
  const s = parseMachO(machoWith(0x80000033, 16, [48, trie.length], trie)).slices[0]!;
  assert.equal(s.exports.complete, false);
  const ms = performance.now() - start;
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});
