// Where the functions of a Go program are: inventory.go against the symbol table that `go tool nm`
// reads (bench/oracle/go.json, from scripts/oracle.ts), and what it says when the file does not tell.
// No test runs Go. Files that no toolchain here makes are built from bytes, or by changing a fixture.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXTRA } from "../scripts/extra-fixtures.ts";
import { digestRows } from "../scripts/oracle.ts";
import { runOperation } from "../src/ops/registry.ts";
import { type GoFunc, goBuildInfo, goFunctions, goRecords, ownTable } from "../src/readers/go.ts";
import { layout } from "../src/readers/layout.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
const KEYS = JSON.parse(readFileSync(join(import.meta.dirname, "..", "bench", "oracle", "go.json"), "utf8"))
  .files as Record<string, Any>;
const [ELF, MACHO, PE] = ["go-symtab-x86_64-linux", "go-symtab-aarch64-macos", "go-symtab-x86_64-windows.exe"] as const;
const FORMAT: Record<string, string> = { [ELF]: "elf", [MACHO]: "macho", [PE]: "pe" };
const OLD = "go-hello-x86_64-linux"; // go1.24.7, whose pclntab header still has the start of the code
const fixture = (f: string) => Buffer.from(readFileSync(join(EXTRA, f)));

/** inventory.go on these bytes: every function, and the coverage. */
async function inventory(b: Buffer, search = "") {
  const ws = mkdtempSync(join(tmpdir(), "reax-go-"));
  try {
    writeFileSync(join(ws, "f"), b);
    const r = await runOperation(
      "inventory.go",
      { path: "f", limit: 10_000, search },
      { workspace: ws, home: join(ws, "home") },
    );
    return {
      data: r.data as Any,
      funcs: (r.data as Any).items as GoFunc[],
      coverage: r.coverage,
      notes: r.limitations.join("\n"),
      text: r.text,
    };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}
const read = (b: Buffer, format = "elf") => goFunctions(b, layout(b, format)[0]!)!;
const nameless = (funcs: GoFunc[]) => funcs.every((f) => f.entry === null);

/** The file offset and address of a program's pclntab. */
function pclntab(b: Buffer, format: string): { at: number; addr: bigint } {
  const at = b.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff, 0, 0, format === "macho" ? 4 : 1, 8]));
  const { sections, segments } = layout(b, format)[0]!;
  const x = [...sections, ...segments].find((s) => s.offset !== null && at >= s.offset && at < s.offset + s.fileSize)!;
  return { at, addr: BigInt(x.addr!) + BigInt(at - x.offset!) };
}
/** The file offset of its module data: the only aligned place that points at the pclntab and at its names. */
function moduleData(b: Buffer, format: string): number {
  const { at, addr } = pclntab(b, format);
  const word = Buffer.alloc(8);
  word.writeBigUInt64LE(addr);
  const names = addr + b.readBigUInt64LE(at + 8 + 3 * 8);
  for (let o = b.indexOf(word); o >= 0; o = b.indexOf(word, o + 1))
    if (o % 8 === 0 && b.readBigUInt64LE(o + 8) === names) return o;
  throw new Error("no module data");
}
/** The words of module data that hold addresses reax relies on. */
const POINTERS = [0, 1, 4, 7, 10, 13, 16, 20, 21, 22];

/** Takes away the names a stripped file lacks: the symbol table and, in ELF, the section headers. */
function strip(b: Buffer, format: string) {
  if (format === "elf") {
    const [shoff, n] = [Number(b.readBigUInt64LE(40)), b.readUInt16LE(60)];
    for (const s of layout(b, format)[0]!.sections)
      if (s.name === ".symtab" || s.name === ".strtab") b.fill(0, s.offset!, s.offset! + s.fileSize);
    b.fill(0, shoff, shoff + n * 64);
    b.fill(0, 40, 48);
    b.fill(0, 60, 64);
  } else if (format === "pe") {
    const pe = b.readUInt32LE(0x3c);
    b.fill(0, b.readUInt32LE(pe + 12));
    b.fill(0, pe + 12, pe + 20);
  } else {
    let p = 32;
    while (b.readUInt32LE(p) !== 2) p += b.readUInt32LE(p + 4); // LC_SYMTAB
    b.fill(0, b.readUInt32LE(p + 8), b.readUInt32LE(p + 8) + b.readUInt32LE(p + 12) * 16);
    b.fill(0, b.readUInt32LE(p + 16), b.readUInt32LE(p + 16) + b.readUInt32LE(p + 20));
    b.fill(0, p + 8, p + 24);
    // and the names of Go's own sections, which a linker need not keep
    for (let o = b.indexOf("__go"); o >= 0 && o < 4096; o = b.indexOf("__go", o + 1)) b.write("__xx", o, "latin1");
  }
  return b;
}

test("[+RX-1/go-addresses] every function of a Go 1.27 program has the address go tool nm gives, as ELF, Mach-O and PE, whole and with the names taken away", async () => {
  for (const [f, format] of Object.entries(FORMAT)) {
    const whole = await inventory(fixture(f));
    assert.ok(KEYS[f].nm.count > 1400, `${f}: ${KEYS[f].nm.count} functions in nm's list`);
    assert.deepStrictEqual(digestRows(whole.funcs), KEYS[f].nm, f);
    assert.deepEqual([whole.coverage, whole.notes], ["complete", ""], f);
    const bare = await inventory(strip(fixture(f), format));
    assert.deepStrictEqual(bare.funcs, whole.funcs, `${f}, names taken away`);
    assert.equal(bare.notes, format === "elf" ? "no section headers" : "", f);
  }
});

test("[+RX-1/go-addresses] the start of the code is found when its address is a chained fixup, or is left to the relocations", async () => {
  // Mach-O: a chained fixup holds the target in its low 36 bits, as an address or as an offset from
  // the image's; bits 51 to 62 lead to the next one
  const image = 0x100000000n;
  const want = (await inventory(fixture(MACHO))).funcs;
  for (const base of [0n, image]) {
    const b = fixture(MACHO);
    const m = moduleData(b, "macho");
    for (const i of POINTERS) b.writeBigUInt64LE((b.readBigUInt64LE(m + i * 8) - base) | (2n << 51n), m + i * 8);
    const r = await inventory(b);
    assert.deepStrictEqual(r.funcs, want, `base ${base}`);
    assert.equal(r.coverage, "complete");
  }
  // ELF: lld leaves these words 0 in a position-independent file; its relocations have the values
  const { b, at } = leftToRelocations();
  const r = await inventory(b);
  assert.deepStrictEqual(digestRows(r.funcs), KEYS[ELF].nm);
  assert.equal(r.coverage, "complete");
  // the symbol reader, which asks whether such a file has a table of its own, needs them as well
  assert.equal(ownTable(b, layout(b, "elf")[0]!), true);
  b.writeBigUInt64LE(1n, at + 8); // the first is no longer a relocation of that type
  assert.ok(nameless((await inventory(b)).funcs));
  assert.equal(ownTable(b, layout(b, "elf")[0]!), false);
  // DT_RELASZ says more than the file holds: the relocations up to its end are applied
  for (const size of [BigInt(b.length), 1n << 63n]) {
    const long = leftToRelocations();
    long.b.writeBigUInt64LE(size, long.at - 48 + 24);
    const all = await inventory(long.b);
    assert.deepStrictEqual(digestRows(all.funcs), KEYS[ELF].nm, `DT_RELASZ ${size}`);
    assert.deepEqual([all.coverage, all.notes], ["complete", ""]);
  }
});

/** The ELF fixture with the pointers of its module data 0, and relocations that give them, from `at`
 * on in the file; `more` others follow them. */
function leftToRelocations(more = 0): { b: Buffer; at: number } {
  const b = fixture(ELF);
  const m = moduleData(b, "elf");
  const added = (b.length + 4095) & ~4095;
  const where = 0x7000_0000n; // where the added bytes are loaded
  const moduleAddr = BigInt(layout(b, "elf")[0]!.sections.find((s) => s.offset === m)!.addr!);
  const size = (POINTERS.length + more) * 24;
  const d = Buffer.alloc(48 + size);
  // DT_RELA, DT_RELASZ, DT_NULL
  for (const [k, v] of [7n, where + 48n, 8n, BigInt(size)].entries()) d.writeBigUInt64LE(v, k * 8);
  for (let k = 0; k < POINTERS.length + more; k++) {
    const i = POINTERS[k] ?? 40; // word 40 is not read
    d.writeBigUInt64LE(moduleAddr + BigInt(i * 8), 48 + k * 24);
    d.writeBigUInt64LE(8n, 48 + k * 24 + 8); // R_X86_64_RELATIVE
    d.writeBigUInt64LE(b.readBigUInt64LE(m + i * 8), 48 + k * 24 + 16);
    b.writeBigUInt64LE(0n, m + i * 8);
  }
  const header = (type: number, to: number) => {
    let p = 64;
    while (b.readUInt32LE(p) !== type) p += 56;
    b.writeUInt32LE(to, p);
    for (const [k, v] of [BigInt(added), where, where, BigInt(d.length), BigInt(d.length)].entries())
      b.writeBigUInt64LE(v, p + 8 + k * 8);
  };
  header(4, 1); // PT_NOTE becomes the PT_LOAD of the added bytes
  header(0x6474e551, 2); // PT_GNU_STACK becomes PT_DYNAMIC
  return { b: Buffer.concat([b, Buffer.alloc(added - b.length), d]), at: added + 48 };
}

const CODE = 0x401000n;
const DATA = 0x500000n;
const FUNCS: [string, bigint][] = [
  ["main.main", 0x10n],
  ["main.other", 0x40n],
  ["runtime.goexit", 0x90n],
];
interface Shape {
  size?: 4 | 8;
  be?: boolean;
  /** The pclntab's magic: 0xfffffff1 is Go 1.20 and later, 0xfffffffa Go 1.16 and 1.17. */
  magic?: number;
  /** The start of the code in the pclntab's header. */
  start?: bigint;
  /** The pieces of the code: offsets and address of each. */
  pieces?: [bigint, bigint, bigint][];
  /** Changes the words of the module data. */
  change?: (words: bigint[]) => void;
  /** Changes the pclntab, given the offsets of its names and of its functions. */
  table?: (b: Buffer, names: number, functions: number) => void;
  /** Loaded before the pclntab, and after the module data. */
  before?: Buffer;
  after?: Buffer;
}
/** A Go program of three functions made of bytes: an ELF file with a page of code at CODE and, at
 * DATA, a pclntab and module data. */
function program(o: Shape = {}): Buffer {
  const { size = 8, be = false, magic = 0xfffffff1, start = 0n, pieces = [], before = Buffer.alloc(0) } = o;
  const num = (v: bigint | number, n: number = size) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++)
      b[be ? n - 1 - i : i] = Number((BigInt.asUintN(64, BigInt(v)) >> BigInt(8 * i)) & 0xffn);
    return b;
  };
  const words = (v: readonly (bigint | number)[]) => Buffer.concat(v.map((x) => num(x)));
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((8 - (b.length % 8)) % 8)]);
  const old = magic === 0xfffffffa;
  const cell = old ? size : 4; // an entry of the function table
  const place = (off: bigint) => {
    const p = pieces.find(([from, to]) => off >= from && off <= to);
    return p ? p[2] + off - p[0] : CODE + off;
  };
  const [first, end] = [FUNCS[0]![1], 0xa0n];
  const names = pad(Buffer.from(FUNCS.map(([n]) => `${n}\0`).join("")));
  const heads = pad(Buffer.alloc(8 + (old ? 7 : 8) * size));
  const parts = [heads.length, 0, 0, 0, 0];
  parts[1] = parts[0]! + names.length;
  for (const i of [2, 3, 4]) parts[i] = parts[i - 1]! + 8;
  const records = Math.ceil(((FUNCS.length * 2 + 1) * cell) / 8) * 8;
  const functions = Buffer.alloc(records + FUNCS.length * 16);
  let name = 0;
  for (const [i, [n, off]] of FUNCS.entries()) {
    const entry = num(old ? place(off) : off, cell);
    entry.copy(functions, i * 2 * cell);
    num(records + i * 16, cell).copy(functions, (i * 2 + 1) * cell);
    entry.copy(functions, records + i * 16);
    num(name, 4).copy(functions, records + i * 16 + cell);
    name += n.length + 1;
  }
  num(old ? place(end) : end, cell).copy(functions, FUNCS.length * 2 * cell);
  words([FUNCS.length, 1, ...(old ? [] : [start]), ...parts]).copy(heads, 8);
  num(magic, 4).copy(heads, 0);
  heads.set([1, size], 6);
  const table = Buffer.concat([heads, names, Buffer.alloc(24), functions]);
  o.table?.(table, parts[0]!, parts[4]!);
  const at = DATA + BigInt(before.length);
  const map = pad(words(pieces.flat()));
  const p = parts.map((x) => at + BigInt(x));
  const n = BigInt(FUNCS.length + 1);
  const module = [at, ...[p[0]!, 8n, 8n, p[1]!, 2n, 2n, p[2]!, 8n, 8n, p[3]!, 8n, 8n, p[4]!, 8n, 8n, p[4]!, n, n, 0n]];
  module.push(place(first), place(end), CODE, place(end), ...Array.from({ length: 24 }, () => 0n));
  if (pieces.length) module.splice(41, 3, at + BigInt(table.length), BigInt(pieces.length), BigInt(pieces.length));
  o.change?.(module);
  const data = Buffer.concat([before, table, map, words(module), o.after ?? Buffer.alloc(0)]);
  // the ELF header, then one program header for the code and one for the data
  const wide = size === 8;
  const elf = Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, be ? 2 : 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ...[
      num(2, 2),
      num(wide ? (be ? 22 : 62) : be ? 20 : 3, 2),
      num(1, 4),
      num(CODE),
      num(wide ? 64 : 52),
      num(0),
      num(0, 4),
    ],
    ...[wide ? 64 : 52, wide ? 56 : 32, 2, 0, 0, 0].map((x) => num(x, 2)),
    ...[[5, 0x1000, CODE, 0x1000] as const, [6, 0x2000, DATA, data.length] as const].flatMap(
      ([flags, off, addr, len]) =>
        wide
          ? [num(1, 4), num(flags, 4), ...[off, addr, addr, len, len, 4096].map((x) => num(x))]
          : [1, off, addr, addr, len, len, flags, 4096].map((x) => num(x)),
    ),
  ]);
  return Buffer.concat([elf, Buffer.alloc(0x2000 - elf.length), data]);
}
const listed = (start = CODE) => FUNCS.map(([name, off]) => ({ name, entry: `0x${(start + off).toString(16)}` }));
/** The same 64-bit program as a Mach-O file with two segments, one of code and one of data. */
function asMacho(elf: Buffer): Buffer {
  const b = Buffer.from(elf);
  b.fill(0, 0, 0x1000);
  // MH_MAGIC_64, arm64, MH_EXECUTE, two load commands of 144 bytes
  for (const [i, v] of [0xfeedfacf, 0x0100000c, 0, 2, 2, 144].entries()) b.writeUInt32LE(v, i * 4);
  for (const [i, [addr, off, size, prot]] of [
    [CODE, 0x1000, 0x1000, 5] as const,
    [DATA, 0x2000, b.length - 0x2000, 3] as const,
  ].entries()) {
    const p = 32 + i * 72; // LC_SEGMENT_64
    b.writeUInt32LE(0x19, p);
    b.writeUInt32LE(72, p + 4);
    b.write(i ? "__DATA" : "__TEXT", p + 8, "latin1");
    for (const [k, v] of [addr, BigInt(size), BigInt(off), BigInt(size)].entries())
      b.writeBigUInt64LE(v, p + 24 + k * 8);
    for (const k of [56, 60]) b.writeUInt32LE(prot, p + k);
  }
  return b;
}

test("[+RX-1/go-addresses] 32-bit, big-endian and Go 1.16 tables are read, and code that the linker moved apart", () => {
  for (const size of [4, 8] as const)
    for (const be of [false, true]) {
      const r = read(program({ size, be }));
      assert.deepEqual([r.funcs, r.unread, r.version], [listed(), [], "1.20+"], `${size} bytes, ${be}`);
      // Go 1.16 and 1.17 store addresses, which the module data confirms
      const old = read(program({ size, be, magic: 0xfffffffa }));
      assert.deepEqual([old.funcs, old.unread, old.version], [listed(), [], "1.16-1.17"]);
      // the second piece of the code has moved by 0x500: its first function is runtime.goexit
      const pieces: Shape["pieces"] = [
        [0n, 0x80n, CODE],
        [0x80n, 0xa0n, CODE + 0x580n],
      ];
      const moved = read(program({ size, be, pieces }));
      const want = listed();
      want[2]!.entry = "0x401590";
      assert.deepEqual([moved.funcs, moved.unread], [want, []]);
      // without the list of pieces the end of the code does not agree, so no address is given
      const lost = read(program({ size, be, pieces, start: 0n, change: (w) => w.fill(0n, 24) }));
      assert.ok(nameless(lost.funcs));
      assert.match(lost.unread.join(), /the start of the code was not found/);
    }
});

test("[+RX-1/go-addresses] Go 1.16 in Mach-O: an address is the same one when its two places hold different links to the next chained fixup", () => {
  // dyld's bits above the address lead to the next fixup, which need not be equally far from both places
  const b = asMacho(
    program({
      magic: 0xfffffffa,
      table: (x, _names, functions) => {
        const link = (o: number, next: bigint) => x.writeBigUInt64LE(x.readBigUInt64LE(o) | (next << 51n), o);
        for (let i = 0; i <= FUNCS.length; i++) link(functions + i * 16, 4n);
        for (let i = 0; i < FUNCS.length; i++) link(functions + 56 + i * 16, 5n + BigInt(i));
      },
    }),
  );
  const r = read(b, "macho");
  assert.deepEqual([r.funcs, r.unread, r.version], [listed(), [], "1.16-1.17"]);
});

test("[-RX-1/go-addresses] a Go 1.16 table that no module data agrees with is listed with the addresses it holds, and the result says so", () => {
  const says = [
    "no module data that agrees with the pclntab was found: the addresses are the ones the table itself holds",
  ];
  for (const size of [4, 8] as const)
    for (const be of [false, true]) {
      const r = read(program({ size, be, magic: 0xfffffffa, change: (w) => w.fill(0n) }));
      assert.deepEqual([r.funcs, r.unread], [listed(), says], `${size} bytes, ${be}`);
    }
  // carried as data, a program is not where it was linked to be: here all of it is loaded 0x1000 further on
  const carried = program({ magic: 0xfffffffa });
  carried.writeBigUInt64LE(DATA + 0x1000n, 64 + 56 + 16);
  const r = read(carried);
  assert.deepEqual([r.funcs, r.unread], [listed(), says]);
});

test("[-RX-1/go-addresses] the functions of an object file are listed without addresses, because it is not linked yet", async () => {
  const why =
    "the start of the code was not found (this is an object file, which is not linked yet): the functions are listed without addresses";
  // as Go leaves it for the system's linker (go build -buildmode=c-archive): every section at address 0
  const elf = fixture(ELF);
  elf.writeUInt16LE(1, 16); // ET_REL
  elf.writeBigUInt64LE(0n, 32);
  elf.writeUInt16LE(0, 56);
  const [shoff, n] = [Number(elf.readBigUInt64LE(40)), elf.readUInt16LE(60)];
  for (let i = 0; i < n; i++) elf.writeBigUInt64LE(0n, shoff + i * 64 + 16);
  const macho = fixture(MACHO);
  macho.writeUInt32LE(1, 12); // MH_OBJECT
  for (const [f, b] of [
    [ELF, elf],
    [MACHO, macho],
  ] as const) {
    const want = (await inventory(fixture(f))).funcs.map((x) => ({ name: x.name, entry: null }));
    const r = await inventory(b);
    assert.deepStrictEqual(r.funcs, want, f);
    assert.deepEqual([r.data.go, r.coverage, r.notes], [true, "partial", why], f);
  }
  // also where the header gives a start of the code, and where the table holds addresses
  for (const size of [4, 8] as const)
    for (const be of [false, true])
      for (const magic of [0xfffffff1, 0xfffffffa]) {
        const b = program({ size, be, magic, start: CODE });
        b[be ? 17 : 16] = 1;
        const r = read(b);
        assert.ok(nameless(r.funcs) && r.funcs.length === FUNCS.length);
        assert.deepEqual(r.unread, [why], `${size} bytes, ${be}, ${magic}`);
      }
  // with the table at address 0 each of these zeros is a word that points at it
  const zeros = program({ after: Buffer.alloc(8 * 10_001) });
  zeros.writeBigUInt64LE(0n, 64 + 56 + 16);
  assert.match(read(zeros).unread.join(), /more than 10000 words of the file point at the pclntab/);
  zeros.writeUInt16LE(1, 16);
  assert.deepEqual(read(zeros).unread, [why]);
});

const NO_TABLE = "no pclntab of Go 1.16 or later could be read: functions are not listed";
const NO_INFO = "no build information (Go before 1.13, or removed)";
const NO_VERSION = "build information is there, but it names no Go version";
const noTable = (section: string) =>
  `the section ${section} could not be read as a function table of Go 1.16 or later: its functions are not listed`;
const BLOB = "\xff Go buildinf:";

test("[-RX-1/go-addresses] a program whose function table or version cannot be read, but that has a section named after the table, or build information, is called a Go program, and the result is partial", async () => {
  for (const [f, says] of [
    [ELF, noTable(".gopclntab")],
    [MACHO, noTable("__gopclntab")],
    [PE, NO_TABLE],
  ] as const) {
    const whole = (await inventory(fixture(f))).data.buildInfo;
    assert.equal(whole.path, "example.com/reaxaddr");
    // as an obfuscator leaves it: another magic number, and no Go version
    const b = fixture(f);
    b.writeUInt32LE(0x8a20543f, pclntab(b, FORMAT[f]!).at);
    const table = await inventory(b);
    assert.deepEqual([table.data.go, table.data.pclntab, table.coverage, table.notes], [true, null, "partial", says]);
    assert.match(table.text, /^f: Go go1\.27\.5, example\.com\/reaxaddr; functions not listed\n/);
    b.write("unknown_", b.indexOf(BLOB, 0, "latin1") + 33, "latin1");
    const r = await inventory(b, "main.main");
    assert.deepEqual([r.data.go, r.data.pclntab, r.funcs, r.coverage], [true, null, [], "partial"], f);
    assert.equal(r.notes, `${NO_VERSION}\n${says}`, f);
    assert.deepEqual(r.data.buildInfo, { ...whole, goVersion: null }, `${f}: the modules are still read`);
    assert.match(r.text, /^f: Go \(version unknown\), example\.com\/reaxaddr; functions not listed\n/);
  }
  // no build information, and a section named after the table that holds none reax can read
  const header = (b: Buffer) => {
    const i = layout(b, "elf")[0]!.sections.find((s) => s.name === ".gopclntab")!.index;
    return Number(b.readBigUInt64LE(40)) + i * 64;
  };
  for (const [what, change] of [
    ["the form of Go 1.2 to 1.15", (b, at) => b.writeUInt32LE(0xfffffffb, at)],
    ["parts past the end of the file", (b, at) => b.writeUInt32LE(0x7ffffff0, at + 8 + 3 * 8)],
    [
      "a file of debug information, where the section has no bytes",
      (b, at) => {
        b.writeUInt32LE(8, header(b) + 4); // SHT_NOBITS
        b.fill(0, at, at + 8);
      },
    ],
  ] as [string, (b: Buffer, at: number) => void][]) {
    const b = fixture(ELF);
    b.fill(0, b.indexOf(BLOB, 0, "latin1"), b.indexOf(BLOB, 0, "latin1") + 16);
    change(b, pclntab(b, "elf").at);
    const r = await inventory(b);
    assert.deepEqual([r.data.go, r.data.buildInfo, r.coverage], [true, null, "partial"], what);
    assert.equal(r.notes, `${NO_INFO}\n${noTable(".gopclntab")}`, what);
    assert.equal(r.text, "f: Go (version unknown); functions not listed", what);
  }
  // a section without bytes does not hide a table that is there
  const decoy = fixture(ELF);
  decoy.writeUInt32LE(8, header(decoy) + 4);
  assert.deepStrictEqual(digestRows((await inventory(decoy)).funcs), KEYS[ELF].nm);
  // relocations that overwrite the start of the table take away nothing that was read without them
  const { b, at } = leftToRelocations();
  b.writeBigUInt64LE(pclntab(b, "elf").addr, at);
  const r = await inventory(b);
  assert.deepEqual([r.funcs.length, nameless(r.funcs), r.coverage], [KEYS[ELF].nm.count, true, "partial"]);
});

const ZEROS = Array.from({ length: 16 }, () => 0);
/** The text that build information starts with, then these bytes and this text. */
const blob = (after: number[], text = "") =>
  Buffer.concat([Buffer.from(BLOB, "latin1"), Buffer.from(after), Buffer.from(text, "latin1"), Buffer.alloc(64)]);
const C = readFileSync(join(import.meta.dirname, "..", "fixtures", "bin", "hello-x86_64-linux-gnu.2.28-s"));

test("[-RX-1/go-addresses] build information that names no Go version is enough to call a program a Go program, and the result is partial", async () => {
  // the version is empty, and so is the module text; the record is in data that is loaded and writable, as the program's
  // own is
  const at = (C.length + 4095) & ~4095;
  const own = blob([8, 2, ...ZEROS, 0, 0]);
  const loaded = Buffer.concat([C, Buffer.alloc(at - C.length), own]);
  let p = 64;
  while (loaded.readUInt32LE(p) !== 4) p += 56; // PT_NOTE becomes the PT_LOAD of the added bytes
  loaded.writeUInt32LE(1, p);
  loaded.writeUInt32LE(6, p + 4);
  for (const [k, v] of [at, 0x7000_0000, 0x7000_0000, own.length, own.length].entries())
    loaded.writeBigUInt64LE(BigInt(v), p + 8 + k * 8);
  const empty = await inventory(loaded);
  assert.deepEqual([empty.data.go, empty.coverage], [true, "partial"]);
  assert.equal(empty.notes, `${NO_VERSION}\n${NO_TABLE}`);
  // build information further on that names one is another program's
  const both = Buffer.concat([blob([8, 2, ...ZEROS, 7], "unknown\0"), blob([8, 2, ...ZEROS, 8], "go1.27.5\0")]);
  const { own: first, carried } = goRecords(both, null);
  assert.deepEqual(
    [first?.goVersion, carried],
    [null, [{ offset: both.lastIndexOf(BLOB, undefined, "latin1"), goVersion: "go1.27.5", path: null }]],
  );
  // Go 1.13 to 1.17: pointers to two strings, each a pointer and a length
  const strings = (version: string, to = DATA, length = version.length) => {
    const b = Buffer.alloc(128);
    b.write(BLOB, 0, "latin1");
    b[14] = 8;
    for (const [i, v] of [to + 32n, to + 48n, DATA + 64n, BigInt(length)].entries()) b.writeBigUInt64LE(v, 16 + i * 8);
    b.write(version, 64, "latin1");
    const f = program({ before: b });
    return goBuildInfo(f, layout(f, "elf")[0]!);
  };
  assert.equal(strings("go1.17.13")?.goVersion, "go1.17.13");
  assert.deepEqual(strings("unknown"), { goVersion: null, path: null, main: null, deps: [], settings: [] });
  assert.equal(strings("unknown", 0x7000_0000n), null, "its pointers lead nowhere");
  assert.equal(strings("unknown", DATA, 2 ** 40), null, "a version that ends past the end of the file");
});

test("[-RX-1/go-addresses] a C program is not a Go binary, and the result is complete, also when it holds the text that build information starts with", async () => {
  for (const x of [
    Buffer.alloc(0),
    blob([]),
    blob([], " not found\0"),
    blob([0x3d, 0x3d]),
    blob([0x3d, 2, ...ZEROS, 1, 65]), // no pointer size
    blob([8, 6, ...ZEROS, 1, 65]), // no flags that Go writes
    blob([8, 2, ...ZEROS, 0, 0xff, 0xff, 0xff, 0x7f]), // no version, and a module text longer than the file
  ]) {
    const r = await inventory(Buffer.concat([C, x]));
    assert.deepEqual([r.data.go, r.data.buildInfo, r.coverage, r.notes], [false, null, "complete", ""]);
    assert.equal(r.text, "f: not a Go binary (no build information and no pclntab)");
  }
});

test("[-RX-1/go-addresses] a function whose entry in the table is not the one in its own record has no address, and is counted", async () => {
  for (const [f, format] of Object.entries(FORMAT)) {
    const whole = (await inventory(fixture(f))).funcs;
    for (const where of ["table", "record"]) {
      const b = fixture(f);
      const { at } = pclntab(b, format);
      const functab = at + Number(b.readBigUInt64LE(at + 8 + 7 * 8));
      const cell = functab + 700 * 8;
      const o = where === "table" ? cell : functab + b.readUInt32LE(cell + 4);
      b.writeUInt32LE(b.readUInt32LE(o) + 0x40, o);
      const r = await inventory(b);
      const want = whole.map((x, i) => (i === 700 ? { name: x.name, entry: null } : x));
      assert.deepStrictEqual(r.funcs, want, `${f}, ${where}`);
      const says = "1 functions have no address: their entries in the table and in their own records differ";
      assert.deepEqual([r.coverage, r.notes], ["partial", says], `${f}, ${where}`);
    }
  }
});

test("[-RX-1/go-addresses] with module data that is gone or damaged, the functions are listed without addresses and the result is partial", async () => {
  for (const [f, format] of Object.entries(FORMAT)) {
    const intact = (await inventory(fixture(f))).funcs.map((x) => x.name);
    const b = fixture(f);
    const m = moduleData(b, format);
    b.fill(0, m, m + 24 * 8);
    const r = await inventory(b);
    assert.deepEqual(
      r.funcs,
      intact.map((name) => ({ name, entry: null })),
      f,
    );
    assert.equal(r.coverage, "partial", f);
    assert.match(
      r.notes,
      /^the start of the code was not found \(no module data that agrees with the pclntab was found\): the functions are listed without addresses$/,
    );
    assert.match((await inventory(b, "main.main")).text, /\n {2}- {2}main\.main$/);
  }
  // each word that is checked, one at a time: the five parts twice for the functions, the count, the ends
  for (const i of [...POINTERS, 17]) {
    const r = read(program({ change: (w) => (w[i] = w[i]! + 8n) }));
    assert.ok(nameless(r.funcs) && r.unread.length === 1, `word ${i}: ${r.unread}`);
  }
});

test("[-RX-1/go-addresses] a decoy that points at the pclntab but fails the checks is not used, and records that contradict each other are not trusted", () => {
  const good = program();
  const m = moduleData(good, "elf");
  const copy = (start: bigint, end = start) => {
    const w = Buffer.from(good.subarray(m, m + 48 * 8));
    w.writeBigUInt64LE(start + 0x10n, 20 * 8);
    w.writeBigUInt64LE(end + 0xa0n, 21 * 8);
    w.writeBigUInt64LE(start, 22 * 8);
    return w;
  };
  // a record whose end does not fit its start, after the real one
  const decoy = read(program({ after: copy(CODE + 0x100n, CODE) }));
  assert.deepEqual([decoy.funcs, decoy.unread], [listed(), []]);
  // the same record twice says one thing; a record that passes every check and says another does not
  assert.deepEqual(read(program({ after: copy(CODE) })).funcs, listed());
  const two = read(program({ after: copy(CODE + 0x100n) }));
  assert.ok(nameless(two.funcs));
  assert.match(two.unread.join(), /module data records that agree with the pclntab contradict each other/);
});

test("[-RX-1/go-addresses] the start in the pclntab's header is used only without module data, only where code is, and the result says so", async () => {
  const gone = (w: bigint[]) => void w.fill(0n);
  // module data decides when it is there
  assert.deepEqual(read(program({ start: CODE + 0x100n })).funcs, listed());
  const header = read(program({ start: CODE + 0x100n, change: gone }));
  assert.deepEqual(header.funcs, listed(CODE + 0x100n));
  assert.match(header.unread.join(), /the addresses rest on the start of the code that the pclntab's own header gives/);
  for (const start of [0n, 1n, DATA, CODE + 0x1000n, (1n << 63n) + 8n]) {
    const r = read(program({ start, change: gone }));
    assert.ok(nameless(r.funcs), `start ${start}`);
  }
  // a real Go 1.24 program: the same addresses, and partial
  const b = fixture(OLD);
  const m = moduleData(b, "elf");
  b.fill(0, m, m + 24 * 8);
  const r = await inventory(b);
  assert.deepStrictEqual(digestRows(r.funcs), KEYS[OLD].funcs);
  assert.equal(r.coverage, "partial");
});

test("[-RX-1/go-addresses] functions with addresses outside the executable parts of the file are counted", () => {
  // the last function lies past the page of code; the module data agrees
  const far = read(
    program({
      table: (b, _names, functions) => {
        b.writeUInt32LE(0x5000, functions + 16);
        b.writeUInt32LE(0x5000, functions + 32 + 2 * 16); // in its own record
        b.writeUInt32LE(0x5010, functions + 24);
      },
      change: (w) => (w[21] = CODE + 0x5010n),
    }),
  );
  assert.equal(far.funcs[2]!.entry, "0x406000");
  assert.deepEqual(far.unread, ["1 functions have addresses outside the parts of the file marked executable"]);
  // Mach-O: the other sections of __TEXT share its permissions, but hold no code
  const b = fixture(MACHO);
  const m = moduleData(b, "macho");
  const start = b.readBigUInt64LE(m + 22 * 8);
  const { at, addr } = pclntab(b, "macho");
  for (const i of [20, 21, 22]) b.writeBigUInt64LE(b.readBigUInt64LE(m + i * 8) - start + addr, m + i * 8);
  assert.ok(at > 0);
  assert.match(read(b, "macho").unread.join(), /^1436 functions have addresses outside/);
});

test("[-RX-1/go-addresses] another program's function table inside the file is not taken for the program's own", () => {
  // a program carried as data is not where it was linked to be, so its module data points elsewhere;
  // its header gives a start of the code, as Go 1.18 to 1.25 write it
  const inner = Buffer.concat([Buffer.alloc(64), program({ start: CODE }).subarray(0x2000)]);
  inner.write("main.evil", inner.indexOf("main.main"), "latin1");
  assert.deepEqual(read(program({ before: inner })).funcs, listed());
  // when nothing tells which is the program's, the result says so
  const unknown = read(program({ before: inner, change: (w) => w.fill(0n) }));
  assert.match(
    unknown.unread.join("\n"),
    /^2 Go function tables were found, and which one is the program's is not known: the first is listed$/m,
  );
});

test("[-RX-1/go-addresses] a name offset outside the name table, and a record past the end of the file, give no name and are counted", () => {
  for (const off of [-1, -0x40, 0x7fffffff, 40]) {
    const r = read(program({ table: (b, _n, f) => b.writeInt32LE(off, f + 32 + 16 + 4) }));
    assert.deepEqual(r.funcs[1], { name: "", entry: "0x401040" }, `offset ${off}`);
    assert.deepEqual(r.unread, ["1 functions have no name: their name offsets lie outside the pclntab's name table"]);
  }
  const lost = read(program({ table: (b, _n, f) => b.writeUInt32LE(0xfffffff0, f + 12) }));
  assert.deepEqual(lost.funcs[1], { name: "", entry: "0x401040" });
  assert.deepEqual(lost.unread, ["1 functions have no name: their records lie past the end of the file"]);
  // a file cut inside the table lists the functions it has, without addresses: the module data is gone
  const b = program();
  const cut = read(b.subarray(0, b.indexOf("runtime.goexit") + 16 + 24 + 20));
  assert.deepEqual([cut.funcs.length, nameless(cut.funcs)], [2, true]);
  assert.match(cut.unread.join("\n"), /^1 functions of the pclntab lie past the end of the file$/m);
});

test("[-RX-1/go-addresses] a program cut short, at each of 23 lengths, gives the right address or none for each function it still lists", async () => {
  for (const f of [ELF, MACHO, PE, OLD]) {
    const whole = fixture(f);
    const want = (await inventory(whole)).funcs;
    let partial = 0;
    let none = 0;
    for (let k = 1; k < 24; k++) {
      const { funcs, coverage } = await inventory(whole.subarray(0, Math.floor((whole.length * k) / 24)));
      if (coverage === "complete") assert.deepStrictEqual(funcs, want, `${f} cut at ${k}/24`);
      else if (funcs.length) partial++;
      for (const [i, x] of funcs.entries()) {
        assert.ok(x.name === want[i]!.name || x.name === "", `${f} cut at ${k}/24: ${x.name}`);
        assert.ok(x.entry === want[i]!.entry || x.entry === null, `${f} cut at ${k}/24: ${x.name} ${x.entry}`);
        if (x.entry === null) none++;
      }
    }
    // Go 1.24's header still has the start of the code when the module data is cut off
    assert.ok(partial > 0 && none > 0 === (f !== OLD), `${f}: ${partial} partial lists, ${none} without an address`);
  }
});

test("[-RX-1/go-addresses] 16 MB of decoy records, false headers or relocations, and half a million functions with one name, each take under 2 seconds of processor time, 10 on an Intel Mac", () => {
  const MB = 1 << 20;
  // not the clock: on a busy machine that measures the other programs too
  const quick = <T>(what: string, f: () => T): T => {
    const heap = process.memoryUsage().heapUsed;
    const start = process.cpuUsage();
    const r = f();
    const used = process.cpuUsage(start);
    const ms = (used.user + used.system) / 1000;
    assert.ok(ms < 2000 * SLOW, `${what} took ${Math.round(ms)} ms`);
    assert.ok(process.memoryUsage().heapUsed - heap < 512 * MB, what);
    return r;
  };
  const m = moduleData(program(), "elf");
  const one = program().subarray(m, m + 24 * 8);
  const bad = Buffer.from(one);
  bad.writeBigUInt64LE(CODE + 1n, 21 * 8);
  const pointer = one.subarray(0, 8);
  // records that each give the code 100,000 pieces, all of them in the file
  const pieces = Buffer.concat([one, Buffer.alloc(24 * 8)]);
  for (const [i, v] of [DATA, 100_000n, 100_000n].entries()) pieces.writeBigUInt64LE(v, (41 + i) * 8);
  for (const [what, fill, found] of [
    ["records that pass every check", one, false],
    ["records that fail the last check", bad, false],
    ["words that point at the pclntab", pointer, false],
    ["records with a long list of pieces", pieces, false],
    ["ones", Buffer.from([0xff]), true],
  ] as const) {
    const b = program({ after: Buffer.alloc(16 * MB, fill) });
    const r = quick(what, () => read(b));
    assert.equal(nameless(r.funcs), !found, what);
    if (!found) assert.match(r.unread.join(), /more than 10000 words of the file point at the pclntab/, what);
  }
  // false tables before the program's own, which has module data: more than are tried
  const table = Buffer.alloc(256);
  program({ start: CODE }).copy(table, 0, 0x2000, m);
  const headers = program({ before: Buffer.alloc(16 * MB, table) });
  assert.match(
    quick("false tables", () => read(headers)).unread.join(),
    /^65537 Go function tables were found.*\(the first 4096 were tried\)/,
  );
  const { b } = leftToRelocations(Math.floor((16 * MB) / 24));
  assert.deepStrictEqual(digestRows(quick("relocations", () => read(b)).funcs), KEYS[ELF].nm);
  // functions that share one record
  const n = MB / 2;
  const many = program({ start: CODE, after: Buffer.alloc(8 * n) });
  const functab = 0x2000 + Number(many.readBigUInt64LE(0x2000 + 8 + 7 * 8));
  many.writeBigUInt64LE(BigInt(n), 0x2008);
  const record = many.readUInt32LE(functab + 4);
  for (let i = FUNCS.length; i < n; i++) if (functab + i * 8 >= m) many.writeUInt32LE(record, functab + i * 8 + 4);
  assert.equal(quick("half a million functions", () => read(many)).funcs.length, n);
  // false build information: a version of 4,000 bytes whose module length does not end
  const info = Buffer.alloc(64, 0xff);
  info.write("\xff Go buildinf:", 0, "latin1");
  info.set([8, 2], 14);
  info.fill(0, 16, 32);
  info.set([0x92, 0x1f], 32); // 3986 bytes, up to the 0xff of another header
  info.write("go1.27.0", 34, "latin1");
  assert.equal(
    quick("false build information", () => goBuildInfo(Buffer.alloc(16 * MB, info), null)),
    null,
  );
  // and build information that names no version, each with a module text that runs to the end of the file
  info.fill(0, 32);
  info.write("\x07unknown\xff\xff\xff\x7f", 32, "latin1");
  const unread: string[] = [];
  const none = quick("no Go version", () => goBuildInfo(Buffer.alloc(16 * MB, info), null, unread));
  assert.deepEqual([none?.goVersion, unread.length], [null, 1]);
});
