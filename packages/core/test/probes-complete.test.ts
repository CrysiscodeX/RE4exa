// The native probes say what they did not read: a limitation for each record that is skipped and each
// list that is cut, with a count, and `incomplete` for the lists it leaves short.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalize } from "../src/evidence/jcs.ts";
import { elfInfo, NATIVE_CAP, parseElf } from "../src/probes/builtin/elf.ts";
import { machoInfo, parseMachO } from "../src/probes/builtin/macho.ts";
import { parsePe, peInfo } from "../src/probes/builtin/pe.ts";
import { wasmInfo } from "../src/probes/builtin/wasm.ts";
import { makeElf64, makeMachO, makePe64, makeWasm } from "../src/testing/gen.ts";
import { fakeCtx, runOn } from "../src/testing/harness.ts";

const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
type Lists = { notes?: string[]; cuts?: string[]; incomplete?: string[] };

test("the native probes: a file larger than what is read of it has a limitation", async () => {
  for (const [probe, bytes, cap] of [
    [elfInfo, makeElf64(), NATIVE_CAP],
    [peInfo, makePe64(), NATIVE_CAP],
    [machoInfo, makeMachO(), NATIVE_CAP],
    [wasmInfo, makeWasm(), 256 * 1024 * 1024],
  ] as const)
    for (const [size, said] of [
      [cap, false],
      [cap + 1, true],
    ] as const) {
      const ctx = fakeCtx(bytes);
      const { limitations } = await probe.run({ ...ctx, subject: { ...ctx.subject, size } });
      const want = `only the first ${cap} of the file's ${cap + 1} bytes were read`;
      assert.equal(limitations!.includes(want), said, `${probe.id} ${size}`);
    }
});

test("the native probes: an ordinary file has no `incomplete` and no `cuts`", () => {
  for (const r of [
    parseElf(makeElf64({ imports: many(64) })),
    parsePe(makePe64({ exports: ["f"] })),
    parseMachO(makeMachO()).slices[0]!,
  ])
    assert.ok(!("incomplete" in r) && !("cuts" in r));
});

test("the native probes: a list given only up to a limit is a limitation, and not among what could not be read", async () => {
  const n = 100_001;
  const undefinedSymbols = Buffer.alloc(n * 16, Buffer.from([0, 0, 0, 0, 1, ...Array(11).fill(0)]));
  const strings = 56 + undefinedSymbols.length; // every name is the empty string at its start
  const macho = Buffer.concat([
    words(0xfeedfacf, 0x100000c, 0, 6, 1, 24, 0, 0, 2, 24, 56, n, strings, 4),
    undefinedSymbols,
    words(0),
  ]);
  for (const [probe, bytes, list, said] of [
    [
      elfInfo,
      makeElf64({ imports: many(65) }),
      "imports",
      "65 imported symbols, of which only the first 64 are listed",
    ],
    [
      elfInfo,
      makeElf64({ exports: many(n) }),
      "exports",
      `${n} exported symbols, of which only the first 100000 are listed`,
    ],
    [peInfo, makePe64({ exports: many(n) }), "exports", `export names: ${n}, of which the first 100000 are listed`],
    [machoInfo, macho, "imports", `${n} imports, of which the first 100000 are listed`],
  ] as const) {
    const { result, limitations } = await runOn(probe, bytes);
    const whole = result as unknown as { slices?: Lists[] } & Lists;
    const r = whole.slices?.[0] ?? whole;
    assert.deepEqual([r.notes ?? [], r.cuts, r.incomplete], [[], [said], [list]], said);
    assert.ok(limitations!.includes(whole.slices ? `slice arm64: ${said}` : said), said);
  }
});

test("elf.info: a section named like a property of every object adds no marker, and the result has a digest", async () => {
  const extraSections = ["constructor", "toString", "hasOwnProperty", "__proto__", ".gopclntab"];
  const { result } = await runOn(elfInfo, makeElf64({ extraSections }));
  assert.deepEqual((result as { markers: string[] }).markers, ["go"]);
  assert.match(canonicalize(result), /"markers":\["go"\]/);
});

test("elf.info: an own name, search path or interpreter that cannot be read is said, and no list is short", async () => {
  // the dynamic section, the third program header, starts with NEEDED, SONAME, RUNPATH
  const file = (change: (b: Buffer, dynamic: number) => void) => {
    const b = Buffer.from(makeElf64({ soname: "me.so", runpath: "/x" }));
    change(b, Number(b.readBigUInt64LE(64 + 2 * 56 + 8)));
    return b;
  };
  const cases: [change: (b: Buffer, dynamic: number) => void, said: RegExp][] = [
    [(b, d) => b.writeBigUInt64LE(2n ** 60n, d + 24), /^1 of the SONAME, RPATH and RUNPATH entries could/m],
    [(b, d) => b.writeUInt32LE(0xffff, d + 40), /^1 of the SONAME, RPATH and RUNPATH entries could/m],
    [(b) => b.writeBigUInt64LE(2n ** 40n, 64 + 56 + 8), /^the interpreter's name could not be read/m],
    [(b) => b.writeBigUInt64LE(3n, 64 + 56 + 32), /^the interpreter's name is cut/m],
    [(b) => b.writeUInt32LE(0xffffff, Number(b.readBigUInt64LE(40)) + 64), /^1 section names could not be read/m],
  ];
  for (const [change, said] of cases) {
    const b = file(change);
    const { limitations } = await runOn(elfInfo, b);
    assert.match(limitations!.join("\n"), said);
    assert.ok(!("incomplete" in parseElf(b)), String(said));
  }
});

test("pe.info: a cut export list and an own name that is not mapped are limitations", async () => {
  const cut = await runOn(peInfo, makePe64({ exports: many(100_001) }));
  assert.match(cut.limitations!.join("\n"), /^export names: 100001, of which the first 100000 are listed$/m);
  assert.deepEqual((cut.result as { incomplete: string[] }).incomplete, ["exports"]);

  const b = Buffer.from(makePe64({ exports: ["f"] }));
  b.writeUInt32LE(0x7ffffff, 0x400 + 0x200 + 12); // .edata follows .idata
  const own = await runOn(peInfo, b);
  assert.match(own.limitations!.join("\n"), /^the DLL's own name is not mapped$/m);
  assert.ok(!("incomplete" in (own.result as object)));

  for (const length of [256, 257]) {
    const long = await runOn(peInfo, makePe64({ exports: ["f"], dllName: "n".repeat(length) }));
    const said = /^the DLL's own name is cut to 256 bytes or missing$/m.test(long.limitations!.join("\n"));
    assert.equal(said, length > 256, `${length} bytes`);
    assert.ok(!("incomplete" in (long.result as object)), "it is no export's name");
  }
});

test("pe.info: data directories past the optional header's declared size are read", () => {
  // room for one directory, where the count says two: the second, the import directory, is then also
  // the first section's name. llvm-readobj 18.1.3 lists the same import for this file.
  const b = Buffer.from(makePe64({ imports: { "KERNEL32.dll": ["ExitProcess"] } }));
  const optional = 0x58;
  const sections = Buffer.from(b.subarray(optional + 240, optional + 240 + 2 * 40));
  b.writeUInt16LE(112 + 8, 0x54);
  b.writeUInt32LE(2, optional + 108);
  b.copy(sections, 0, optional + 120, optional + 128);
  sections.copy(b, optional + 120);
  const info = parsePe(b);
  assert.deepEqual(info.imports, [{ dll: "KERNEL32.dll", functions: ["ExitProcess"] }]);
  assert.deepEqual([info.notes, info.incomplete], [[], undefined]);

  // a file that ends after the first directory, and has no sections
  b.writeUInt16LE(0, 0x44 + 2);
  const cut = parsePe(b.subarray(0, optional + 120));
  assert.deepEqual(cut.notes, ["the file ends inside its data directories: 2, of which the first 1 were read"]);
  assert.deepEqual([cut.imports, cut.incomplete], [[], ["exports", "imports", "links"]]);
});

test("wasm.info: each list that is cut is a limitation, with how many the module declares", async () => {
  const sections = Array.from({ length: 300 }, () => Buffer.from([0, 2, 1, 0x61]));
  const { result, limitations } = await runOn(
    wasmInfo,
    Buffer.concat([makeWasm({ exports: many(10_000) }), ...sections]), // and the generator's own export
  );
  const info = result as { declared: Record<string, number>; customSections: string[]; truncated: boolean };
  assert.deepEqual([info.customSections.length, info.truncated], [256, true]);
  assert.deepEqual(limitations, [
    `${info.declared.sections} sections, of which the first 256 are listed`,
    `${info.declared.customSections} custom sections, of which the first 256 are listed`,
    "10001 exports, of which the first 10000 are listed",
  ]);
  assert.ok(info.declared.customSections! >= 300 && info.declared.sections! > info.declared.customSections!);
  const whole = await runOn(wasmInfo, makeWasm({ exports: many(9_999) }));
  assert.deepEqual(whole.limitations, []);
  assert.ok(!("declared" in (whole.result as object)));
});

test("wasm.info: imports that are not listed still give their modules, up to 10,000 of them", async () => {
  const leb3 = (v: number) => [(v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, v >> 14];
  // functions named f, each from the module `from` gives, a name of 5 letters
  const read = async (n: number, from: (i: number) => string) => {
    const one = (i: number) => Buffer.from([5, ...Buffer.from(from(i)), 1, 0x66, 0, 0]);
    const body = Buffer.concat([Buffer.from(leb3(n)), ...Array.from({ length: n }, (_, i) => one(i))]);
    const section = Buffer.from([2, ...leb3(body.length)]);
    const { result, findings } = await runOn(wasmInfo, Buffer.concat([makeWasm().subarray(0, 8), section, body]));
    const { modules, imports } = result as { modules?: string[]; imports: unknown[] };
    return { modules, listed: imports.length, found: findings!.length };
  };
  const later = (at: number) => (i: number) => (i < at ? "first" : "later");
  assert.deepEqual(await read(10_000, later(9_999)), { modules: undefined, listed: 10_000, found: 2 });
  assert.deepEqual(await read(10_001, later(10_000)), { modules: ["first", "later"], listed: 10_000, found: 2 });
  const own = (i: number) => `${i}`.padStart(5, "m");
  assert.deepEqual(await read(10_001, own), { modules: undefined, listed: 10_000, found: 10_000 });
});

const words = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => {
    b.writeUInt32LE(x >>> 0, i * 4);
  });
  return b;
};

/** A universal file whose 64 slices are all the same bytes: a thin arm64 file of one repeated command. */
function shared(commands: number, command: Buffer, data = Buffer.alloc(0)): Buffer {
  const size = commands * command.length;
  const head = words(0xfeedfacf, 0x100000c, 0, 6, commands, size, 0, 0);
  const thin = Buffer.concat([head, Buffer.alloc(size, command), data]);
  const h = Buffer.alloc(8 + 64 * 20);
  h.writeUInt32BE(0xcafebabe, 0);
  h.writeUInt32BE(64, 4);
  for (let i = 0; i < 64; i++)
    [0x100000c, 0, h.length, thin.length, 0].forEach((v, k) => {
      h.writeUInt32BE(v, 8 + i * 20 + k * 4);
    });
  return Buffer.concat([h, thin]);
}

test("macho.info: slices that share one table are charged for each entry read, and say where they stop", () => {
  // private external symbols: neither an import, nor an export, nor a name to charge
  const entries = Buffer.alloc(20_000 * 16, Buffer.from([1, 0, 0, 0, 0x1f, ...Array(11).fill(0)]));
  const symbols = parseMachO(shared(1, words(2, 24, 56, 20_000, 56, 16), entries)).slices;
  const libraries = parseMachO(shared(10_000, words(0xc, 32, 24, 0, 0, 0, 0x61, 0))).slices;
  const stop = /export and import names stop here/;
  for (const [slices, lists, said] of [
    [symbols, ["exports", "imports"], stop],
    [libraries, ["exports", "imports", "links"], /^library names may be missing: 10000 load commands, of which/],
  ] as const) {
    const i = slices.findIndex((s) => s.notes);
    assert.ok(i > 0, "the first slices are read whole");
    const s = slices[i]!;
    assert.deepEqual([s.exports.complete, s.imports.complete, s.incomplete], [false, false, lists]);
    assert.match(s.notes!.join("\n"), said);
    assert.match(s.notes!.join("\n"), stop);
    assert.ok(slices.slice(i).every((x) => x.incomplete?.includes("imports")));
  }
  assert.equal(libraries[0]!.dylibs.length, 10_000);
  assert.ok(libraries.reduce((n, s) => n + s.dylibs.length, 0) < 64 * 10_000);
});

test("macho.info: imports are also the names that only the loader's bind tables have, in either byte order", async () => {
  const name = (s: string) => [0x40, ...Buffer.from(`${s}\0`)];
  // from library 1 `_write`; from any library `_spare` and `_own`, which the symbol table defines
  const stream = Buffer.from([0x11, ...name("_write"), 0x51, 0x70, 0, 0x90, 0x3d, ...name("_spare"), 0x90]);
  const opcodes = Buffer.concat([stream, Buffer.from([...name("_own"), 0x90])]);
  const file = (swap: boolean, bytes = opcodes, cut = 0) => {
    const at = 32 + 48 + 24;
    const head = [0xfeedfacf, 0x100000c, 0, 6, 2, 72, 0, 0];
    const info = [0x80000022, 48, 0, 0, at + 32 + 13, bytes.length + cut, ...Array(6).fill(0)];
    const b = Buffer.concat([
      words(...head, ...info, ...[2, 24, at, 2, at + 32, 13]),
      ...[words(1), Buffer.from([1, 0, 0, 0]), Buffer.alloc(8)], // _read, undefined
      ...[words(7), Buffer.from([0x0e, 1, 0, 0]), Buffer.alloc(8)], // _own, in section 1, local
    ]);
    if (swap) for (let i = 0; i < b.length; i += 4) if (i < at || (i - at) % 16 === 0) b.subarray(i, i + 4).reverse();
    return Buffer.concat([b, Buffer.from("\0_read\0_own\0\0"), bytes]);
  };
  for (const swap of [false, true]) {
    const { result } = await runOn(machoInfo, file(swap));
    const { slices } = result as unknown as ReturnType<typeof parseMachO>;
    assert.deepEqual(slices[0]!.imports, { count: 3, names: ["_read", "_spare", "_write"], complete: true });
    assert.ok(!("notes" in slices[0]!));
  }
  const { limitations } = await runOn(machoInfo, file(false, opcodes, 1));
  assert.match(limitations!.join("\n"), /imports may be missing: the bind table runs past the end of the file/);
  // 64 slices share one stream: each byte of it is charged to the file once for each slice
  const [info, ops] = [words(0x80000022, 48, 0, 0, 80, 1_000_000, ...Array(6).fill(0)), Buffer.alloc(1_000_000, 0x90)];
  stream.copy(ops);
  const { slices } = parseMachO(shared(1, info, ops));
  const i = slices.findIndex((s) => s.notes);
  assert.ok(i > 10 && i < 64, `slice ${i} is the first that is not read whole`);
  assert.deepEqual(slices[0]!.imports, { count: 2, names: ["_spare", "_write"], complete: true });
  assert.match(slices[i]!.notes!.join("\n"), /export and import names stop here/);
  assert.ok(slices.slice(i).every((s) => !s.imports.complete && s.incomplete?.includes("imports")));
});

test("macho.info: sections outside their load command are counted", async () => {
  // LC_SEGMENT_64 with room for one section, which says it has 5
  const b = Buffer.concat([words(0xfeedfacf, 0x100000c, 0, 6, 1, 152, 0, 0), words(0x19, 152), Buffer.alloc(144)]);
  b.writeUInt32LE(5, 32 + 64);
  const { limitations } = await runOn(machoInfo, b);
  assert.match(limitations!.join("\n"), /^slice arm64: 4 sections could not be read/m);
});
