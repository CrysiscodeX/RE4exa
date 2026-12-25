// Whose Go information inventory.go gives: a program's own build information, that of other Go programs its file carries,
// and what is said when nothing ties a function table to the program. What a program that carries another must answer is
// what Go's own debug/buildinfo says of the program (bench/oracle/go.json, from scripts/oracle.ts). No test runs Go: the
// carriers are made from the committed programs, and records and tables from bytes.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import { goBuildInfo, goRecords, oldTable } from "../src/readers/go.ts";
import { layout } from "../src/readers/layout.ts";
import { EXEC, elf } from "./elf-file.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
const REAX = join(import.meta.dirname, "..");
const KEYS = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "go.json"), "utf8")).files as Record<string, Any>;
const extra = (f: string) => Buffer.from(readFileSync(join(REAX, "fixtures", "extra", f)));
const [LINUX, WINDOWS, MACOS] = ["go-hello-x86_64-linux", "go-hello-x86_64-windows.exe", "go-symtab-aarch64-macos"];
const C = readFileSync(join(REAX, "fixtures", "bin", "hello-x86_64-linux-gnu.2.28-s"));
const EXE = readFileSync(join(REAX, "fixtures", "bin", "hello-x86_64-windows-gnu-s.exe"));
const FIRST_SLICE = "only the first slice of a universal binary is read";
const NO_START =
  "the start of the code was not found (no module data that agrees with the pclntab was found): the functions are listed without addresses";
const later = (at: number) =>
  `a Go function table is at file offset ${at}, but no section is named after it and no module data points at it, so it is not known whether it is this program's`;
const older = (at: number) =>
  `a function table of Go 1.2 to 1.15 is at file offset ${at}; without build information or a section named after it, it is not known whether it is this program's`;

/** Runs an operation on these bytes. */
async function ask(b: Uint8Array, op = "inventory.go", args: Any = op === "inventory.go" ? { limit: 1 } : {}) {
  const ws = mkdtempSync(join(tmpdir(), "reax-carried-"));
  try {
    writeFileSync(join(ws, "f"), b);
    const r = await runOperation(op, { path: "f", ...args }, { workspace: ws, home: join(ws, "home") });
    return { ...r, data: r.data as Any, lines: r.text.split("\n") };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const varint = (v: number): number[] => (v < 0x80 ? [v] : [(v % 0x80) | 0x80, ...varint(Math.floor(v / 0x80))]);
const MAGIC = Buffer.from("\xff Go buildinf:", "latin1");
/** A record of Go 1.18 or later: 32 bytes, then the version and the module text, each after its length. `length` is what
 * the record says of the text, when that is not so. */
function record(version: string, text: string, length?: number[]): Buffer {
  const body = Buffer.from(text, "utf8");
  return Buffer.concat([
    MAGIC,
    Buffer.from([8, 2, ...Array.from({ length: 16 }, () => 0), ...varint(version.length)]),
    Buffer.from(version, "latin1"),
    Buffer.from(length ?? varint(body.length)),
    body,
  ]);
}
/** A module text as the go command writes it, between two marks of 16 bytes. */
const module = (path: string) => `${"<".repeat(16)}path\t${path}\nmod\t${path}\t(devel)\t\n${">".repeat(16)}`;
const INNER = record("go1.20.3", module("example.com/inner"));
const inner = (offset: number) => ({ offset, goVersion: "go1.20.3", path: "example.com/inner" });

const section = (b: Buffer, format: string, name: string, segment: string | null = null) => {
  const x = layout(b, format)[0]!.sections.find((y) => y.name === name && y.segment === segment)!;
  return { at: x.offset!, end: x.offset! + x.fileSize };
};
/** The file with these bytes written over its own. */
function put(b: Buffer, at: number, bytes: Uint8Array): Buffer {
  const out = Buffer.from(b);
  out.set(bytes, at);
  return out;
}
/** The C program with `data` after its end, on a page of its own that one more segment loads: its PT_NOTE becomes a
 * PT_LOAD with these permissions (4 is read, 2 is write). */
function loading(data: Uint8Array, flags = 4): { b: Buffer; at: number } {
  const at = (C.length + 4095) & ~4095;
  const b = Buffer.concat([C, Buffer.alloc(at - C.length), data]);
  let p = 64;
  while (b.readUInt32LE(p) !== 4) p += 56;
  b.writeUInt32LE(1, p);
  b.writeUInt32LE(flags, p + 4);
  for (const [i, v] of [at, 0x7000_0000, 0x7000_0000, data.length, data.length, 4096].entries())
    b.writeBigUInt64LE(BigInt(v), p + 8 + i * 8);
  return { b, at };
}
/** A function table as Go 1.2 to 1.15 writes it: 8 bytes, the number of functions, an address and an offset for each, and
 * the address where the last one ends. `change` is applied to its words. */
function table(size: 4 | 8 = 8, le = true, change: (words: number[]) => void = () => {}): Buffer {
  const words = [3, 0x1000, 64, 0x1040, 96, 0x1080, 128, 0x10c0, 0];
  change(words);
  const b = Buffer.alloc(8 + words.length * size);
  b.set(le ? [0xfb, 0xff, 0xff, 0xff] : [0xff, 0xff, 0xff, 0xfb]);
  b.set([1, size], 6);
  words.forEach((v, i) => {
    if (size === 4) b[le ? "writeUInt32LE" : "writeUInt32BE"](v, 8 + i * 4);
    else b[le ? "writeBigUInt64LE" : "writeBigUInt64BE"](BigInt(v), 8 + i * 8);
  });
  return b;
}
/** A universal binary of these Mach-O files, each on a boundary of 16 KiB, and the offset of the second. */
function universal(files: Buffer[]): { b: Buffer; second: number } {
  const parts = files.map((f) => Buffer.concat([f, Buffer.alloc(-f.length & 0x3fff)]));
  const head = Buffer.alloc(0x4000);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(files.length, 4);
  let end = head.length;
  files.forEach((f, i) => {
    [f.readUInt32LE(4), f.readUInt32LE(8), end, f.length, 14].forEach((x, k) => {
      head.writeUInt32BE(x, 8 + i * 20 + k * 4);
    });
    end += parts[i]!.length;
  });
  return { b: Buffer.concat([head, ...parts]), second: head.length + parts[0]!.length };
}

/** The build information is what Go's debug/buildinfo says of this file. */
function same(info: Any, file: string, what: string) {
  const k = KEYS[file];
  const mod = (m: Any) => (m ? { path: m.path, version: m.version, sum: m.sum ?? "" } : null);
  const got = {
    goVersion: info?.goVersion,
    path: info?.path,
    main: mod(info?.main),
    deps: info?.deps.map((x: Any) => ({ ...mod(x), replace: mod(x.replace) })),
    settings: info?.settings.map((x: Any) => [x.key, x.value]),
  };
  const deps = k.deps.map((x: Any) => ({ ...mod(x), replace: mod(x.replace) }));
  assert.deepStrictEqual(
    got,
    { goVersion: k.goVersion, path: k.path, main: mod(k.main), deps, settings: k.settings },
    what,
  );
}

test("[+rea.tool/inspect_go_binary] [+leanrea/LEAN-C21] [+leanrea/LEAN-C28] a Go program whose read-only data holds another Go program's record, before its own, has its own build information, also without section names; the other is listed as carried", async () => {
  for (const [f, format, name, segment] of [
    [LINUX, "elf", ".rodata", null],
    [WINDOWS, "pe", ".rdata", null],
    [MACOS, "macho", "__rodata", "__TEXT"],
  ] as const) {
    const whole = await ask(extra(f!));
    assert.deepEqual([whole.data.carried, whole.coverage], [[], "complete"], f);
    const at = section(extra(f!), format, name, segment).at + 3;
    const b = put(extra(f!), at, INNER);
    assert.ok(at < b.lastIndexOf(MAGIC), "it lies before the program's own");
    const r = await ask(b);
    same(r.data.buildInfo, f!, f!);
    assert.deepEqual([r.data.go, r.data.carried, r.coverage, r.limitations], [true, [inner(at)], "complete", []], f);
    assert.deepEqual({ ...r.data, carried: [] }, whole.data, `${f}: nothing else changed`);
    // the line about it follows the program's own and comes before the functions
    const line = `  carries go1.20.3 example.com/inner at file offset ${at}`;
    assert.deepEqual(r.lines, [...whole.lines.slice(0, -1), line, whole.lines.at(-1)], f);
    assert.match(r.lines.at(-1)!, /^ {2}0x[0-9a-f]+ {2}\S/);
    // without the names of the sections: no section table in ELF, other names in Mach-O; a PE file has no such name
    if (format === "elf") for (const o of [40, 44, 60]) b.fill(0, o, o + 4);
    if (format === "macho")
      for (let o = b.indexOf("__go"); o >= 0 && o < 4096; o = b.indexOf("__go", o + 1)) b.write("__xx", o, "latin1");
    const bare = await ask(b);
    same(bare.data.buildInfo, f!, `${f}, without names`);
    assert.deepEqual([bare.data.go, bare.data.carried, bare.data.items], [true, [inner(at)], whole.data.items], f);
    assert.deepEqual(bare.limitations, format === "elf" ? ["no section headers"] : [], f);
  }
});

test("[+rea.tool/inspect_go_binary] [+leanrea/LEAN-C28] other records in the program's own writable data are carried, and those of Go 1.13 to 1.17, which hold pointers, are not listed", async () => {
  // in a Windows program both lie in .data, as a program that embeds another as a slice of bytes has them
  const { at, end } = section(extra(WINDOWS!), "pe", ".data");
  const pointers = Buffer.concat([MAGIC, Buffer.from([8, 0]), Buffer.alloc(16)]);
  const b = put(put(extra(WINDOWS!), end - INNER.length, INNER), at + 0x4000, pointers);
  const r = await ask(b);
  same(r.data.buildInfo, WINDOWS!, "the first in .data is its own");
  assert.deepEqual([r.data.carried, r.coverage], [[inner(end - INNER.length)], "complete"]);
  // of records in two writable segments the first in the file is its own, in whatever order the segments are listed
  const { b: two } = loading(record("go1.27.5", module("second")), 6);
  const both = put(two, section(two, "elf", ".dynamic").at, INNER);
  const s = layout(both, "elf")[0]!;
  for (const segments of [s.segments, [...s.segments].reverse()]) {
    const x = goRecords(both, { ...s, sections: [], segments });
    assert.deepEqual([x.own?.path, x.carried.map((y) => y.path)], ["example.com/inner", ["second"]]);
    assert.equal(goBuildInfo(both, { ...s, sections: [], segments })?.path, "example.com/inner");
  }
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C21] the first record in the program's own place is its own, also one that names no Go version, as obfuscators leave it; a later one there is another program's", async () => {
  const NO_VERSION = "build information is there, but it names no Go version";
  for (const [f, format, name, segment] of [
    [LINUX, "elf", ".data", null],
    [WINDOWS, "pe", ".data", null],
    [MACOS, "macho", "__data", "__DATA"],
  ] as const) {
    const whole = await ask(extra(f!));
    const at = section(extra(f!), format, name, segment).end - INNER.length;
    const own = extra(f!).lastIndexOf(MAGIC);
    assert.ok(own < at, "the program's own is the first of the two");
    const b = put(extra(f!), at, INNER);
    b.fill("x", own + 33, own + 33 + b[own + 32]!);
    // without the names of the sections, so that both lie in the program's own place, its writable data
    if (format === "elf") for (const o of [40, 44, 60]) b.fill(0, o, o + 4);
    if (format === "macho")
      for (let o = b.indexOf("__go"); o >= 0 && o < 4096; o = b.indexOf("__go", o + 1)) b.write("__xx", o, "latin1");
    const r = await ask(b);
    assert.equal(r.data.buildInfo.goVersion, null, f);
    same({ ...r.data.buildInfo, goVersion: KEYS[f!].goVersion }, f!, `${f}: all but the version`);
    assert.deepEqual([r.data.go, r.data.carried, r.data.items], [true, [inner(at)], whole.data.items], f);
    const says = [...(format === "elf" ? ["no section headers"] : []), NO_VERSION];
    assert.deepEqual([r.coverage, r.limitations], ["partial", says], f);
    assert.match(r.lines[0]!, /^f: Go \(version unknown\), example\.com\//, f);
  }
  // the same in a section named after the build information
  const code = { name: ".text", data: Buffer.alloc(16), addr: 0x1000n };
  const two = { name: ".go.buildinfo", data: Buffer.concat([record("unknown", module("own")), INNER]), addr: 0x2000n };
  const named = elf(EXEC, [code, two]);
  const { data } = await ask(named);
  assert.deepEqual([data.go, data.buildInfo.goVersion, data.buildInfo.path], [true, null, "own"]);
  assert.deepEqual(data.carried, [inner(named.lastIndexOf(MAGIC))]);
  assert.equal(goBuildInfo(named, layout(named, "elf")[0]!)?.path, "own");
  // the first of 21 or 22 is its own, and at most 20 of the others are listed
  for (const [n, more] of [
    [21, false],
    [22, true],
  ] as const) {
    const { b, at } = loading(Buffer.alloc(INNER.length * n, INNER), 6);
    const r = goRecords(b, layout(b, "elf")[0]!);
    const others = Array.from({ length: 20 }, (_, i) => inner(at + (i + 1) * INNER.length));
    assert.deepEqual([r.own?.path, r.carried, r.more], ["example.com/inner", others, more], `${n} records`);
  }
  // one that starts in the last byte of the writable data is its own, and one that starts after it is not
  const { b, at } = loading(Buffer.concat([Buffer.alloc(7), INNER]), 6);
  const s = layout(b, "elf")[0]!;
  for (const [fileSize, own, carried] of [
    [8, "example.com/inner", []],
    [7, undefined, [inner(at + 7)]],
  ] as const) {
    const r = goRecords(b, { ...s, segments: s.segments.map((x) => (x.offset === at ? { ...x, fileSize } : x)) });
    assert.deepEqual([r.own?.path, r.carried], [own, carried], `${fileSize} bytes`);
  }
  // a Windows program that holds a copy of itself in writable data, here in place of its last section
  const exe = extra(WINDOWS!);
  const twice = Buffer.concat([exe, exe]);
  const pe = exe.readUInt32LE(0x3c);
  const last = pe + 24 + exe.readUInt16LE(pe + 20) + (exe.readUInt16LE(pe + 6) - 1) * 40;
  for (const [o, v] of [
    [8, exe.length],
    [16, exe.length],
    [20, exe.length],
    [36, 0xc000_0040],
  ] as const)
    twice.writeUInt32LE(v, last + o);
  const [whole, self] = [await ask(exe), await ask(twice)];
  const { goVersion, path } = KEYS[WINDOWS!];
  const copy = { offset: exe.length + exe.indexOf(MAGIC), goVersion, path };
  assert.deepEqual([{ ...self.data, carried: [] }, self.data.carried], [whole.data, [copy]]);
  // the same program cut in the middle of .data
  const { at: from, end } = section(exe, "pe", ".data");
  const cut = await ask(exe.subarray(0, (from + end) >> 1));
  same(cut.data.buildInfo, WINDOWS!, "cut in .data");
  const past = "6 sections or segments run past the end of the file and could not be searched";
  assert.deepEqual([cut.data.go, cut.data.carried, cut.limitations], [true, [], [past]]);
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C21] [-leanrea/LEAN-C28] a C program that carries a Go program is not a Go binary: what it carries is listed, and the result is complete", async () => {
  // a record in read-only data; an installer, which has the program after its own end
  const rodata = section(C, "elf", ".rodata").at;
  const own = (f: string, start: number) => {
    const { goVersion, path } = KEYS[f];
    return { offset: start + extra(f).indexOf(MAGIC), goVersion, path };
  };
  for (const [what, b, carried] of [
    ["read-only data", put(C, rodata, INNER), inner(rodata)],
    ["a Linux program", Buffer.concat([C, extra(LINUX!)]), own(LINUX!, C.length)],
    ["a Windows program", Buffer.concat([EXE, extra(WINDOWS!)]), own(WINDOWS!, EXE.length)],
  ] as const) {
    const r = await ask(b);
    assert.deepEqual([r.data.go, r.data.buildInfo, r.data.pclntab, r.data.items], [false, null, null, []], what);
    assert.deepEqual([r.data.carried, r.coverage, r.limitations], [[carried], "complete", []], what);
    const line = `  carries ${carried.goVersion} ${carried.path} at file offset ${carried.offset}`;
    assert.deepEqual(r.lines, ["f: not a Go binary, but it carries 1:", line], what);
  }
  // nor do the operations that name the function table of a Go program for Windows say anything of one
  for (const op of ["inventory.overview", "inventory.procedures"]) {
    const [alone, with_] = [await ask(EXE, op), await ask(Buffer.concat([EXE, extra(WINDOWS!)]), op)];
    assert.deepEqual([with_.coverage, with_.limitations], [alone.coverage, alone.limitations], op);
  }
  // in memory at another place than it was built for: its functions are listed, but whose they are is not known
  const { b, at } = loading(extra(LINUX!));
  const tableAt = at + section(extra(LINUX!), "elf", ".gopclntab").at;
  const r = await ask(b);
  assert.deepEqual([r.data.go, r.data.buildInfo, r.data.carried], [null, null, [own(LINUX!, at)]]);
  assert.deepEqual([r.coverage, r.limitations], ["partial", [later(tableAt), NO_START]]);
  const total = (await ask(extra(LINUX!))).data.page.total;
  assert.deepEqual([r.data.pclntab, r.data.page.total, r.data.items[0].entry], ["1.20+", total, null]);
  assert.equal(r.lines[0], `f: not known to be a Go binary; ${total} functions`);
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C28] a function table of Go 1.2 to 1.15 in the loaded part of a program that nothing else marks as one of Go: whether it is one is not known, and the result is partial", async () => {
  for (const size of [4, 8] as const)
    for (const le of [true, false]) {
      const { b, at } = loading(Buffer.concat([Buffer.alloc(32), table(size, le)]));
      const r = await ask(b);
      const what = `${size} bytes, ${le ? "little" : "big"}-endian`;
      assert.deepEqual([r.data.go, r.data.pclntab, r.data.items, r.data.carried], [null, null, [], []], what);
      assert.deepEqual([r.coverage, r.limitations], ["partial", [older(at + 32)]], what);
      assert.deepEqual(r.lines, ["f: not known to be a Go binary"], what);
    }
  // one function, whose second address is where it ends; and the first of two tables is the one that is named
  const one = loading(
    Buffer.concat([table(8, true, (w) => w.splice(0, 9, 1, 0x1000, 64, 0x1040, 0)), table(4, false)]),
  );
  assert.deepEqual((await ask(one.b)).limitations, [older(one.at)]);
  const big = loading(Buffer.concat([table(4, false), table()]));
  assert.deepEqual((await ask(big.b)).limitations, [older(big.at)]);
  // not such a table: each of these is one change away from it
  for (const [what, x] of [
    ["no function", table(8, true, (w) => (w[0] = 0))],
    ["more functions than any program has", table(8, true, (w) => (w[0] = 4_000_001))],
    ["it runs out of the file", table(8, true, (w) => (w[0] = 4))],
    ["its addresses do not ascend", table(8, true, (w) => (w[3] = 0x1000))],
    ["its third byte is not zero", put(table(), 5, [1] as unknown as Uint8Array)],
    ["an instruction of 3 bytes", put(table(), 6, [3] as unknown as Uint8Array)],
    ["a pointer of 2 bytes", put(table(), 7, [2] as unknown as Uint8Array)],
    ["cut after its magic", table().subarray(0, 6)],
  ] as [string, Buffer][]) {
    const r = await ask(loading(x).b);
    assert.deepEqual([r.data.go, r.coverage, r.limitations], [false, "complete", []], what);
  }
  // after the end of what is loaded it is not the program's
  const after = await ask(Buffer.concat([C, table()]));
  assert.deepEqual([after.data.go, after.coverage], [false, "complete"]);
  // in a program with build information of its own it changes nothing
  const at = section(extra(LINUX!), "elf", ".rodata").at + 8;
  const go = await ask(put(extra(LINUX!), at, table()));
  assert.deepEqual([go.data.go, go.coverage, go.limitations], [true, "complete", []]);
  // a program for Windows from before Go 1.13: the operations that list functions name the table too
  const old = put(EXE, section(EXE, "pe", ".text").at, table());
  const r = await ask(old);
  assert.deepEqual([r.data.go, r.coverage, r.limitations], [null, "partial", [older(section(EXE, "pe", ".text").at)]]);
  for (const op of ["inventory.overview", "inventory.procedures"]) {
    const x = await ask(old, op);
    const note = "the Go function table also has function starts and was not read";
    assert.deepEqual([x.coverage, x.limitations], ["partial", [note, ...(await ask(EXE, op)).limitations]], op);
  }
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C28] a program with a section named after Go's build information is a Go program, and one without the bytes of that section says they were not read", async () => {
  const name = ".go.buildinfo";
  const NONE = "no pclntab of Go 1.16 or later could be read: functions are not listed";
  const gone = `the section ${name} has no bytes in this file: the build information was not read`;
  const past = "1 sections or segments run past the end of the file and could not be searched";
  const code = { name: ".text", data: Buffer.alloc(16), addr: 0x1000n };
  const own = { name, data: INNER, addr: 0x2000n };
  for (const [what, sections, says] of [
    ["not in the file, as in one of debug information", [{ name, type: 8, size: 64, addr: 0x2000n }], [gone, NONE]],
    ["empty", [{ name, addr: 0x2000n }], [gone, NONE]],
    ["past the end", [{ name, data: Buffer.alloc(8), addr: 0x2000n, offset: 0x7000_0000 }], [past, gone, NONE]],
    [
      "without a record",
      [{ name, data: Buffer.alloc(64), addr: 0x2000n }],
      ["no build information (Go before 1.13, or removed)", NONE],
    ],
    ["two, the second with the record", [{ name, type: 8, size: 64, addr: 0x3000n }, own], [NONE]],
    [
      "the record starts in its last byte",
      [{ ...own, data: Buffer.concat([Buffer.alloc(7), INNER]), size: 8 }],
      [NONE],
    ],
  ] as const) {
    const b = elf(EXEC, [code, ...sections]);
    const r = await ask(b);
    assert.deepEqual([r.data.go, r.coverage, r.limitations], [true, "partial", says], what);
    const path = says[0] === NONE ? "example.com/inner" : undefined;
    assert.equal(r.data.buildInfo?.path, path, what);
    assert.equal(goBuildInfo(b, layout(b, "elf")[0]!)?.path, path, what);
    assert.deepEqual(r.data.carried, [], what);
  }
  // the record of the section counts, not one in the data around it, which is another program's
  const data = { name: ".data", flags: 3, data: INNER, addr: 0x1800n };
  const both = await ask(elf(EXEC, [code, data, { name, data: record("go1.27.5", module("own")), addr: 0x2000n }]));
  assert.deepEqual(
    [both.data.buildInfo.path, both.data.carried.map((x: Any) => x.path)],
    ["own", ["example.com/inner"]],
  );
  const none = await ask(elf(EXEC, [code, data, { name, data: Buffer.alloc(64), addr: 0x2000n }]));
  assert.deepEqual([none.data.go, none.data.buildInfo, none.data.carried.length], [true, null, 1]);
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C21] of a universal binary only the first slice is read: the other slice's build information is neither its own nor carried", async () => {
  const arm = extra(MACOS!);
  const intel = Buffer.from(arm);
  intel.writeUInt32LE(0x01000007, 4);
  intel.write("go1.11.1", intel.indexOf(MAGIC) + 33, "latin1");
  const { b } = universal([arm, intel]);
  const r = await ask(b);
  same(r.data.buildInfo, MACOS!, "two slices");
  assert.deepEqual([r.data.go, r.data.carried, r.coverage, r.limitations], [true, [], "partial", [FIRST_SLICE]]);
  // what the first slice carries has its offset in the file
  const at = section(arm, "macho", "__rodata", "__TEXT").at;
  const inside = await ask(universal([put(arm, at, INNER), intel]).b);
  same(inside.data.buildInfo, MACOS!, "a slice that carries");
  assert.deepEqual(inside.data.carried, [inner(0x4000 + at)]);
  // a first slice of C, or one that is no Mach-O file, beside a Go program
  const c = readFileSync(join(REAX, "fixtures", "bin", "hello-aarch64-macos-s"));
  const mixed = await ask(universal([c, intel]).b);
  assert.deepEqual([mixed.data.go, mixed.data.carried, mixed.limitations], [false, [], [FIRST_SLICE]]);
  const library = Buffer.concat([Buffer.from("!<arch>\n"), Buffer.alloc(120)]);
  const other = await ask(universal([library, intel]).b);
  assert.deepEqual([other.data.go, other.data.carried, other.data.pclntab], [false, [], null]);
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C21] at most 20 carried records are listed, names are cut to 4096 bytes, and what is cut or left out is said", async () => {
  const say = async (...parts: Buffer[]) => (await ask(Buffer.concat([C, ...parts]))) as Any;
  const many = await say(Buffer.alloc(INNER.length * 21, INNER));
  assert.deepEqual(
    many.data.carried,
    Array.from({ length: 20 }, (_, i) => inner(C.length + i * INNER.length)),
  );
  const more = "more than 20 build information records of other Go programs are in the file; the first 20 are listed";
  assert.deepEqual([many.data.go, many.coverage, many.limitations], [false, "partial", [more]]);
  assert.deepEqual([many.lines[0], many.lines.length], ["f: not a Go binary, but it carries more than 20:", 21]);
  const twenty = await say(Buffer.alloc(INNER.length * 20, INNER));
  assert.deepEqual(
    [twenty.data.carried.length, twenty.coverage, twenty.lines[0]],
    [20, "complete", "f: not a Go binary, but it carries 20:"],
  );
  const EXABYTES = [...Array.from({ length: 9 }, () => 0xff), 1];
  const long = `${"p".repeat(4095)}é${"q".repeat(1 << 20)}`;
  const cut = /^1 names are cut: a name is kept to 4096 bytes/;
  for (const [what, b, path, coverage, says] of [
    ["no module text", record("go1.27.5", ""), null, "complete", null],
    ["no marks around it", record("go1.27.5", "path\tx/y\n"), "x/y", "complete", null],
    ["no path in it", record("go1.27.5", "mod\tx/y\t(devel)\t\n"), null, "complete", null],
    ["18 exabytes of text", record("go1.27.5", module("x/y"), EXABYTES), "x/y", "complete", null],
    ["control characters", record("go1.27.5", module("a\x1b[2J\x07\r")), "a\x1b[2J\x07\r", "complete", null],
    ["a path of a megabyte", record("go1.27.5", module(long)), "p".repeat(4095), "partial", cut],
    [
      "a path that the file cuts",
      record("go1.27.5", "path\texample.c", varint(64)),
      "example.c",
      "partial",
      /^the build information record at file offset \d+ is cut: its path is not whole$/,
    ],
    [
      "a text that the file cuts before the path",
      record("go1.27.5", "<<<<", varint(64)),
      null,
      "partial",
      /^the build information record at file offset \d+ is cut: its path is not whole$/,
    ],
  ] as const) {
    const r = await say(b);
    assert.deepEqual(r.data.carried, [{ offset: C.length, goVersion: "go1.27.5", path }], what);
    assert.equal(r.coverage, coverage, what);
    assert.equal(r.limitations.length, says ? 1 : 0, `${what}: ${r.limitations}`);
    if (says) assert.match(r.limitations[0], says, what);
  }
  // none of these names a Go version in a record that is whole
  for (const [what, b] of [
    ["no version", record("unknown", module("x"))],
    ["a version longer than any", record(`go${"1".repeat(5000)}`, module("x"))],
    ["the magic alone, at the end", MAGIC],
    ["a cut header", INNER.subarray(0, 31)],
    ["a cut version", INNER.subarray(0, 36)],
    [
      "a length without an end",
      record(
        "go1.27.5",
        "",
        Array.from({ length: 12 }, () => 0xff),
      ),
    ],
  ] as const) {
    const r = await say(b);
    assert.deepEqual([r.data.go, r.data.carried, r.coverage], [false, [], "complete"], what);
  }
});

test("[-rea.tool/inspect_go_binary] 16 MB of false records, of records or of false function tables take under 2 seconds of processor time, 10 on an Intel Mac, also where each names a version of 4096 bytes or a hundred segments overlap", () => {
  const MB = 1 << 20;
  const quick = <T>(what: string, f: () => T): T => {
    const start = process.cpuUsage();
    const r = f();
    const used = process.cpuUsage(start);
    assert.ok(
      (used.user + used.system) / 1000 < 2000 * SLOW,
      `${what} took ${Math.round((used.user + used.system) / 1000)} ms`,
    );
    return r;
  };
  const fill = (x: Buffer) => Buffer.alloc(16 * MB, x);
  // two records in 52 bytes: 16 for the start of each, then for each a length of 4096 and the first letters of a version,
  // which runs on over the records after it
  const head = [...MAGIC, 8, 2];
  const long = [0x80, 0x20, 0x67, 0x6f];
  const overlapping = Buffer.from([...head, ...head, ...long, ...Array.from({ length: 12 }, () => 0), ...long]);
  for (const [what, x, listed] of [
    ["false magics", Buffer.concat([MAGIC, Buffer.from([8, 1])]), 0],
    ["records without a version", record("unknown", ""), 0],
    ["records", record("go1.27.5", ""), 20],
    ["records whose text runs to the end", record("go1.27.5", "path\tx", [0xff, 0xff, 0xff, 0x7f]), 20],
    ["records that overlap, with versions of 4096 bytes", overlapping, 20],
  ] as const)
    for (const flags of [4, 6]) {
      const { b } = loading(fill(x), flags);
      const s = layout(b, "elf")[0]!;
      const r = quick(what, () => goRecords(b, s));
      assert.deepEqual(
        [r.carried.length, r.more, r.own !== null],
        [listed, listed > 0, flags === 6 && x.length !== 16],
      );
    }
  // records of Go 1.13 to 1.17 in the writable data that all point at one version of 4096 bytes, which follows them
  {
    const strings = 0x7000_0000 + 16 * MB;
    const pointers = Buffer.concat([MAGIC, Buffer.from([8, 0]), Buffer.alloc(16)]);
    for (const o of [16, 24]) pointers.writeBigUInt64LE(BigInt(strings), o);
    const string = Buffer.alloc(16);
    string.writeBigUInt64LE(BigInt(strings + 16));
    string.writeBigUInt64LE(4096n, 8);
    const { b } = loading(Buffer.concat([fill(pointers), string, Buffer.from(`go${"1".repeat(4094)}`)]), 6);
    const r = quick("records that share a version", () => goRecords(b, layout(b, "elf")[0]!));
    assert.deepEqual([r.own?.goVersion?.length, r.carried, r.more], [4096, [], false]);
  }
  // each fails the last check: its addresses do not ascend
  for (const le of [true, false]) {
    const { b } = loading(fill(table(4, le, (w) => (w[3] = 0)).subarray(0, 24)));
    assert.equal(
      quick("false tables", () => oldTable(b, layout(b, "elf")[0]!)),
      null,
    );
  }
  // 100 writable segments that each hold all of the data
  const { b, at } = loading(fill(Buffer.concat([MAGIC, Buffer.from([8, 1])])), 6);
  const s = layout(b, "elf")[0]!;
  const data = s.segments.find((x) => x.offset === at)!;
  const overlap = { ...s, segments: Array.from({ length: 100 }, (_, i) => ({ ...data, index: i })) };
  assert.equal(
    quick("overlapping segments", () => goBuildInfo(b, overlap)),
    null,
  );
  assert.equal(
    quick("overlapping segments, tables", () => oldTable(b, overlap)),
    null,
  );
});
