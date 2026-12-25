// What a small file can make reax do is bounded, and a bound that is reached is said: the limits of
// core's parsers and reax's readers, in time, in memory and in what the result claims.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { runOperation } from "../src/ops/registry.ts";
import { goBuildInfo, goRecords } from "../src/readers/go.ts";
import {
  addressToOffset,
  type LayoutSlice,
  layout,
  offsetFinder,
  offsetToAddress,
  type Region,
} from "../src/readers/layout.ts";
import { NAME_CAP, splitNotes } from "../src/readers/limits.ts";
import { peResources } from "../src/readers/resources.ts";
import { type MachoSegment, macho } from "./debug-only.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; coverage: string; limitations: string[] };
type Run = (op: string, b: Buffer, args?: Any, f?: string) => Promise<Result>;

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
const EXE = "hello-x86_64-windows-gnu-s.exe";
const ELF = "hello-x86_64-linux-gnu.2.28-g";

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-honest-"));
  try {
    await body(async (op, b, args = {}, f = "target.bin") => {
      writeFileSync(join(ws, f), b);
      return (await runOperation(op, { path: f, ...args }, { workspace: ws, home: join(ws, "home") })) as Result;
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/** A copy of a fixture with `change` applied. */
function crafted(f: string, change: (b: Buffer) => void): Buffer {
  const b = Buffer.from(readFileSync(join(BIN, f)));
  change(b);
  return b;
}

/** File offsets of a PE32+ file's headers. */
function pe(b: Buffer) {
  const at = b.readUInt32LE(0x3c);
  const opt = at + 24;
  assert.equal(b.readUInt16LE(opt), 0x20b, "PE32+");
  const nsec = b.readUInt16LE(at + 6);
  const table = opt + b.readUInt16LE(at + 20);
  const offset = (rva: number) => {
    for (let i = 0; i < nsec; i++) {
      const s = table + i * 40;
      const d = rva - b.readUInt32LE(s + 12);
      if (d >= 0 && d < b.readUInt32LE(s + 16)) return b.readUInt32LE(s + 20) + d;
    }
    throw new Error("unmapped");
  };
  return { at, dir: (i: number) => opt + 112 + i * 8, nsec, table, offset };
}

/** The file offset of an ELF64 file's section header, by section name. */
function elfHeader(b: Buffer, name: string): number {
  const table = Number(b.readBigUInt64LE(40));
  const names = Number(b.readBigUInt64LE(table + b.readUInt16LE(62) * 64 + 24));
  for (let i = 0; i < b.readUInt16LE(60); i++) {
    const at = names + b.readUInt32LE(table + i * 64);
    if (b.toString("latin1", at, b.indexOf(0, at)) === name) return table + i * 64;
  }
  throw new Error(`no ${name}`);
}

/** The result, or null when the operation refuses the file or needs another argument. */
async function attempt(run: () => Promise<Result>, what: string): Promise<Result | null> {
  try {
    return await run();
  } catch (e) {
    assert.ok(isCoreError(e), `${what}: ${(e as Error).message}`);
    return null;
  }
}

/** What must not change while a result is complete: the data without the file's own size and
 * digest and, for a model, without the problems it lists (a tensor past the end is a finding). */
function facts(op: string, data: Any): Any {
  if (op === "read.entropy") return data.sections;
  const { size: _s, fileSize: _f, problems: _p, digest: _d, ...rest } = data;
  return rest;
}

/** A copy of a PE fixture whose last section grows over `tail`, which gets its RVA; data directory
 * `dir` points at it. */
function grownPe(f: string, dir: number, tail: (rva: number) => Buffer): Buffer {
  const b0 = readFileSync(join(BIN, f));
  const p = pe(b0);
  let last = p.table;
  for (let i = 1; i < p.nsec; i++)
    if (b0.readUInt32LE(p.table + i * 40 + 20) > b0.readUInt32LE(last + 20)) last = p.table + i * 40;
  const raw = b0.readUInt32LE(last + 20);
  const rva = b0.readUInt32LE(last + 12) + b0.length - raw;
  const t = tail(rva);
  const b = Buffer.concat([b0, t]);
  b.writeUInt32LE(b.length - raw, last + 8);
  b.writeUInt32LE(b.length - raw, last + 16);
  b.writeUInt32LE(rva, p.dir(dir));
  b.writeUInt32LE(t.length, p.dir(dir) + 4);
  return b;
}

/** An ELF64 file of `n` sections at address 1 without bytes, then a string table and `table`, a
 * symbol table whose names the string table holds ("x" at 1). */
function sectionsElf(n: number, size: bigint, type: number, table = Buffer.alloc(0)): Buffer {
  const total = n + 3;
  const data = 64 + total * 64;
  const b = Buffer.alloc(data + 4);
  b.write("\x7fELF", 0, "latin1");
  b.set([2, 1, 1], 4);
  b.writeUInt16LE(3, 16);
  b.writeUInt16LE(62, 18);
  b.writeBigUInt64LE(64n, 40);
  b.writeUInt16LE(64, 58);
  b.writeUInt16LE(total, 60);
  b.writeUInt16LE(total - 1, 62);
  b.write("x", data + 1);
  const header = (i: number, t: number, addr: bigint, offset: number, bytes: bigint, entsize = 0) => {
    const h = 64 + i * 64;
    b.writeUInt32LE(1, h);
    b.writeUInt32LE(t, h + 4);
    b.writeBigUInt64LE(addr, h + 16);
    b.writeBigUInt64LE(BigInt(offset), h + 24);
    b.writeBigUInt64LE(bytes, h + 32);
    b.writeUInt32LE(total - 1, h + 40);
    b.writeBigUInt64LE(BigInt(entsize), h + 56);
  };
  for (let i = 1; i <= n; i++) header(i, type, 1n, 0, size);
  if (table.length) header(n + 1, 2, 0n, data + 4, BigInt(table.length), 24);
  header(n + 2, 3, 0n, data, 4n);
  return Buffer.concat([b, table]);
}

/** Runs `op` and checks that it takes less than `ms` (times SLOW) of processor time, to which a loaded machine
 * adds little, also when it fails: far more than it needs, and far less than it took before the
 * bound it tests. */
async function prompt(ms: number, op: () => Promise<Result>): Promise<Result> {
  const start = process.cpuUsage();
  try {
    return await op();
  } finally {
    const { user, system } = process.cpuUsage(start);
    const took = (user + system) / 1000;
    assert.ok(took < ms * SLOW, `${Math.round(took)} ms`);
  }
}

test("[-RX-1/coverage-overview] inventory.native is partial, with a reason, where core's parser stops at a limit, and complete below it", async () => {
  const importing = (functions: number, dlls: number, length: number) =>
    grownPe(EXE, 1, (rva) => {
      const table = (dlls + 1) * 20;
      const names = table + (functions + 1) * 8;
      const t = Buffer.alloc(names + 8 + functions * (length + 3), 0);
      for (let i = 0; i < dlls; i++) {
        t.writeUInt32LE(rva + table, i * 20);
        t.writeUInt32LE(rva + names, i * 20 + 12);
      }
      t.write("a.dll", names);
      for (let i = 0; i < functions; i++) {
        const at = names + 8 + i * (length + 3);
        t.writeBigUInt64LE(BigInt(rva + at), table + i * 8);
        t.write(`f${i}`.padEnd(length, "q"), at + 2);
      }
      return t;
    });
  await withDir(async (run) => {
    for (const [f, d, l] of [
      [5000, 1, 8],
      [1, 4095, 8],
      [2, 1, NAME_CAP],
    ] as const) {
      const r = await run("inventory.native", importing(f, d, l), { limit: 5000 });
      assert.deepEqual([r.data.slices[0].imports.count, r.coverage], [f * d, "complete"], `${f} x ${d}, ${l}`);
    }
    for (const [f, d, l, note] of [
      [100_001, 1, 8, /import function cap reached/],
      [1, 4097, 8, /import directory: more than 4096 DLLs/],
      [2, 1, NAME_CAP + 1, /import names: 2 are cut/],
    ] as const) {
      const r = await run("inventory.native", importing(f, d, l));
      const s = r.data.slices[0];
      // each leaves functions or parts of their names out, and only the second a DLL
      assert.deepEqual(
        [s.linksComplete, s.imports.complete, r.coverage],
        [d === 1, false, "partial"],
        `${f} x ${d}, ${l}`,
      );
      assert.match(r.limitations.join("\n"), note);
    }
    // a wasm module with more custom sections than core names
    const wasm = Buffer.concat([Buffer.from("\0asm\x01\0\0\0", "latin1"), Buffer.alloc(300 * 4, "\0\x02\x01c")]);
    const r = await run("inventory.native", wasm);
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join("\n"), /300 custom sections; the markers name the first 256/);
  });
});

test("[-RX-1/note-amplification] the limitations an operation hides are counted once each, whatever prefix the shown ones get", async () => {
  /** How many limitations a result says there are: those shown and those counted. */
  const all = (r: Result) => {
    const n = splitNotes(r.limitations);
    assert.ok(n.hidden > 0 && n.shown.length === 50, r.limitations.at(-1));
    return n.shown.length + n.hidden;
  };
  const thin = (slice: number) => {
    const n = 60;
    const b = Buffer.alloc(32 + 72 + n * 80);
    [0xfeedfacf, 0x100000c, 0, 2, 1, b.length - 32, 0, 0, 0x19, b.length - 32].forEach((v, i) => {
      b.writeUInt32LE(v, i * 4);
    });
    b.writeUInt32LE(slice ? 0x1000007 : 0x100000c, 4);
    b.writeUInt32LE(1, 32 + 48); // the segment has bytes in the file, and so have its sections, from byte 1 on
    b.writeUInt32LE(n, 32 + 64);
    for (let i = 0; i < n; i++) {
      b.writeBigUInt64LE((1n << 60n) + BigInt(slice * 1000 + i), 32 + 72 + i * 80 + 40);
      b.writeUInt32LE(1, 32 + 72 + i * 80 + 48);
    }
    return b;
  };
  const fat = Buffer.alloc(4096 * 5);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  for (const i of [0, 1]) {
    const b = thin(i);
    fat.writeUInt32BE(i ? 0x1000007 : 0x100000c, 8 + i * 20);
    fat.writeUInt32BE(4096 + i * 8192, 8 + i * 20 + 8);
    fat.writeUInt32BE(b.length, 8 + i * 20 + 12);
    b.copy(fat, 4096 + i * 8192);
  }
  await withDir(async (run) => {
    // 300 sections with an impossible size, and an architecture core cannot read for that reason
    const elf = sectionsElf(300, 1n << 60n, 1);
    assert.equal(all(await run("inventory.segments", elf)), 301);
    // two slices with 60 such sections each
    assert.equal(all(await run("inventory.segments", fat)), 120);
    // and one limitation of each operation's own: sections past the end of the file
    assert.equal(all(await run("read.entropy", fat)), 121);
    // the overview has that one too, and a note about each slice's missing symbol table
    assert.equal(all(await run("inventory.overview", fat)), 123);
  });
});

test("[-RX-1/note-amplification] false Go headers cost nothing: one module text is read, and up to a limit", async () => {
  // 12,000 headers, each of whose module text runs to the end of the file
  const one = Buffer.alloc(48);
  one.write("\xff Go buildinf:", 0, "latin1");
  one.set([8, 2], 14);
  one.set([0, 0xff, 0xff, 0xff, 0x7f], 32);
  const elf = readFileSync(join(BIN, ELF));
  await withDir(async (run) => {
    const r = await prompt(3000, () =>
      run("inventory.go", Buffer.concat([elf, Buffer.alloc(one.length * 12_000, one)])),
    );
    assert.deepEqual([r.data.go, r.coverage], [false, "complete"]);
    // the older header, whose addresses are looked up in 10,000 sections
    const old = Buffer.alloc(32);
    one.copy(old, 0, 0, 14);
    old.set([8, 0], 14);
    old.writeBigUInt64LE(0x99999999n, 16);
    const b = sectionsElf(10_000, 0n, 1);
    const pad = Buffer.alloc(16 - (b.length % 16));
    await prompt(3000, () => run("inventory.go", Buffer.concat([b, pad, Buffer.alloc(32 * 20_000, old)])));
  });
  const text = (length: number, version = "go1.22") => {
    const varint = [(length & 0x7f) | 0x80, ((length >> 7) & 0x7f) | 0x80, (length >> 14) & 0x7f];
    const named = Buffer.from([version.length, ...Buffer.from(version, "latin1")]);
    return Buffer.concat([one.subarray(0, 32), named, Buffer.from(varint)]);
  };
  const line = "path\texample.com/x\n";
  const unread: string[] = [];
  const whole = goBuildInfo(Buffer.concat([text(line.length), Buffer.from(line)]), null, unread);
  assert.deepEqual([whole?.goVersion, whole?.path, unread], ["go1.22", "example.com/x", []]);
  const long = Buffer.concat([text(1_100_000), Buffer.from(line), Buffer.alloc(1_100_000, 0x61)]);
  assert.equal(goBuildInfo(long, null, unread)?.path, "example.com/x");
  assert.match(unread.join(), /the module information is 1100000 bytes; the first 1048576 were read/);
  // of several texts the first, also where only a later record names a Go version; within the same limit
  const other = "path\texample.com/y\n";
  const both = (version: string) =>
    Buffer.concat([text(line.length, "unknown"), Buffer.from(line), text(other.length, version), Buffer.from(other)]);
  const paths = ["go1.22", "unknown"].map((version) => goRecords(both(version), null));
  assert.deepEqual(
    paths.map((x) => [x.own?.goVersion, x.own?.path, x.carried.map((y) => y.path)]),
    [
      [null, "example.com/x", ["example.com/y"]],
      [null, "example.com/x", []],
    ],
  );
  const cut: string[] = [];
  const unnamed = Buffer.concat([text(1_100_000, "unknown"), Buffer.from(line), Buffer.alloc(1_100_000, 0x61)]);
  assert.equal(goBuildInfo(unnamed, null, cut)?.path, "example.com/x");
  assert.deepEqual(cut, ["the module information is 1100000 bytes; the first 1048576 were read"]);
});

const DIR = 0x80000000;
/** A resource tree: one type whose names each have one language, all with the data entry `leaf`.
 * `name` gives a name's id field; `after` follows the tree, at the offset it is given. */
function resourceTree(
  type: number,
  count: number,
  name: (i: number, end: number) => number,
  size: number,
  after: (rva: number) => Buffer,
) {
  return (rva: number) => {
    const end = 40 + count * 32 + 16;
    const t = Buffer.alloc(end);
    t.writeUInt16LE(1, 14);
    t.writeUInt32LE(type, 16);
    t.writeUInt32LE(DIR + 24, 20);
    t.writeUInt16LE(count, 24 + 14);
    for (let i = 0; i < count; i++) {
      const lang = 40 + count * 8 + i * 24;
      t.writeUInt32LE(name(i, end) >>> 0, 40 + i * 8);
      t.writeUInt32LE(DIR + lang, 44 + i * 8);
      t.writeUInt16LE(1, lang + 14);
      t.writeUInt32LE(end - 16, lang + 20);
    }
    t.writeUInt32LE(rva + end, end - 16);
    t.writeUInt32LE(size, end - 12);
    return Buffer.concat([t, after(rva)]);
  };
}

test("[-RX-1/note-amplification] resources that share or overlap a name, a string table or a directory are decoded within the file's size", async () => {
  const read = (b: Buffer) => async () => {
    const set = peResources(b, layout(b, "pe")[0]!);
    return { data: set, coverage: "", limitations: set.notes };
  };
  const name = Buffer.alloc(2 + 131_070, 0x61);
  name.writeUInt16LE(65_535, 0);
  // 30,000 resources with one name of 65,535 characters
  const same = grownPe(
    EXE,
    2,
    resourceTree(
      10,
      30_000,
      (_, end) => DIR + end,
      0,
      () => name,
    ),
  );
  const a = await prompt(2000, read(same));
  assert.equal(a.data.resources.length, 30_000);
  assert.ok(a.data.resources.reduce((n: number, r: Any) => n + r.name.length, 0) <= same.length + 16 * 1024 * 1024);
  assert.match(a.limitations.join("\n"), /names are cut/);
  // the same, with each name one byte further on: none can be reused
  const spread = grownPe(
    EXE,
    2,
    resourceTree(
      10,
      10_000,
      (i, end) => DIR + end + i,
      0,
      () => Buffer.alloc(210_000, 0x61),
    ),
  );
  assert.match((await prompt(1000, read(spread))).limitations.join("\n"), /names are cut/);
  // 3,000 string tables over one block of 16 strings of 65,535 characters
  const block = Buffer.concat(Array.from({ length: 16 }, () => name));
  const strings = grownPe(
    EXE,
    2,
    resourceTree(
      6,
      3000,
      (i) => i + 1,
      block.length,
      () => block,
    ),
  );
  const s = await prompt(1500, read(strings));
  assert.ok(s.data.strings.reduce((n: number, x: Any) => n + x.text.length, 0) <= strings.length + 16 * 1024 * 1024);
  assert.match(s.limitations.join("\n"), /names are cut/);
  // 3,000 directories, each one byte after the last, that all list 65,536 entries
  const overlap = grownPe(EXE, 2, (rva) => {
    const t = resourceTree(
      10,
      3000,
      (i) => i,
      0,
      () => Buffer.alloc(600_000, 0xff),
    )(rva);
    for (let i = 0; i < 3000; i++) t.writeUInt32LE(DIR + 40 + 3000 * 32 + 16 + i, 44 + i * 8);
    return t;
  });
  assert.match((await prompt(1000, read(overlap))).limitations.join("\n"), /resource entries could not be read/);
});

test("[-RX-1/coverage-symbol] read.symbol gives the first 1,000 symbols of a name, says how many there are, and finds their offsets promptly", async () => {
  const table = (n: number) => {
    const t = Buffer.alloc((n + 1) * 24);
    for (let i = 1; i <= n; i++) {
      t.writeUInt32LE(1, i * 24);
      t[i * 24 + 4] = 0x12;
      t.writeUInt16LE(0xfff1, i * 24 + 6);
      t.writeBigUInt64LE(BigInt(0x9000000 + i), i * 24 + 8);
    }
    return t;
  };
  await withDir(async (run) => {
    const r = await prompt(4000, () => run("read.symbol", sectionsElf(10_000, 1n, 8, table(20_000)), { name: "x" }));
    assert.deepEqual([r.data.symbols.length, r.coverage], [1000, "partial"]);
    assert.match(r.limitations.join("\n"), /20000 symbols have this name; the first 1000 are listed/);
    const whole = await run("read.symbol", sectionsElf(1, 1n, 8, table(1000)), { name: "x" });
    assert.deepEqual([whole.data.symbols.length, whole.coverage], [1000, "complete"]);
  });
  // the lookup for many addresses gives what the one for a single address gives
  let x = 3;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return Math.floor((x / 2 ** 32) * n);
  };
  for (let round = 0; round < 200; round++) {
    const sections = Array.from({ length: rnd(8) }, () => ({
      addr: rnd(9) ? `0x${rnd(40).toString(16)}` : null,
      size: rnd(12),
      offset: rnd(4) ? rnd(100) : null,
      fileSize: rnd(12),
    }));
    const s = { segments: [], sections } as unknown as LayoutSlice;
    const find = offsetFinder(s);
    for (let a = 0n; a < 55n; a++)
      assert.equal(find(a), addressToOffset(s, a).offset, JSON.stringify({ a: `${a}`, s }));
  }
});

/** Where a segment or section puts one of its addresses in the file. */
function place(x: Region, v: bigint): number | null {
  const from = Number(v - BigInt(x.addr!));
  return x.offset !== null && from < x.fileSize ? x.offset + from : null;
}

/** Where an address is, by the rule and without regard to time: the first segment that has it loads it, and puts it at
 * its own place, unless one of its sections, not a zero-filled one, starts where the two disagree; then only the bytes
 * of its sections are in the file. In an ELF file the sections decide only when the file holds the bytes of no loaded
 * section, notes not counted. */
function byRule(s: LayoutSlice, a: bigint): { offset: number | null; region: Region | null; section: Region | null } {
  const has = (x: Region) => a >= BigInt(x.addr!) && a < BigInt(x.addr!) + BigInt(x.size);
  const region = s.segments.find(has) ?? null;
  const loaded = s.sections.filter((x) => x.perms !== null);
  const program = loaded.some((x) => x.kind !== "SHT_NOTE" && x.size > 0 && place(x, BigInt(x.addr!)) !== null);
  const own = loaded.filter((x) => x.segment === null || (region && ["", x.segment].includes(region.name)));
  const partly =
    region !== null &&
    !(region.kind === "PT_LOAD" && program) &&
    own.some((x) => {
      const v = BigInt(x.addr!);
      const inside = v >= BigInt(region.addr!) && v < BigInt(region.addr!) + BigInt(region.size);
      return x.size > 0 && x.kind !== "zerofill" && inside && place(region, v) !== place(x, v);
    });
  const holding = own.filter(has);
  const kept = holding.find((x) => place(x, a) !== null);
  const section = (partly && kept) || holding[0] || null;
  if (!region) return { offset: null, region, section };
  return { offset: partly ? (kept ? place(kept, a) : null) : place(region, a), region, section };
}

test("[+rea.tool/address_to_file_offset] in any table of segments and sections an address is where the rule puts it, and the lookup for many addresses and the way back from an offset agree", () => {
  let x = 11;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return Math.floor((x / 2 ** 32) * n);
  };
  let [partly, back] = [0, 0];
  /** ELF: the addresses that a segment and a section put at different places, by which of them is right. */
  const elf = { segment: 0, section: 0 };
  for (let round = 0; round < 900; round++) {
    const mach = rnd(2) > 0;
    // an ELF file with only debug information has the bytes of notes and of what is not loaded, a program others too
    const kinds = rnd(2) ? ["SHT_NOTE", "SHT_NOBITS"] : ["SHT_PROGBITS", "SHT_NOTE", "SHT_NOBITS"];
    const names = ["__A", "__B", ""];
    const region = (of: Partial<Region>): Region => {
      const size = rnd(12);
      const offset = rnd(4) ? rnd(60) : null;
      const fileSize = offset === null ? 0 : size;
      return { index: 0, segment: null, addr: `0x${rnd(40).toString(16)}`, size, offset, fileSize, ...of } as Region;
    };
    const segments = Array.from({ length: 1 + rnd(4) }, () => {
      const [size, offset] = [rnd(24), rnd(4) ? rnd(60) : null];
      const name = mach ? names[rnd(3)]! : "PT_LOAD";
      const kind = mach ? "LC_SEGMENT_64" : "PT_LOAD";
      return region({ name, kind, size, offset, fileSize: offset === null ? 0 : rnd(size + 1), perms: "r-x" });
    });
    const sections = Array.from({ length: rnd(7) }, () => {
      const unloaded = !mach && rnd(6) === 0;
      const kind = unloaded ? "SHT_PROGBITS" : mach ? (rnd(6) ? "regular" : "zerofill") : kinds[rnd(kinds.length)]!;
      const zero = kind === "zerofill" || kind === "SHT_NOBITS";
      const x = region({ name: `s${rnd(9)}`, kind, type: 0, flags: 2, perms: unloaded ? null : "r-x" });
      // most lie as the first segment puts them, as in an ordinary program
      const g = segments[0]!;
      const from = Number(BigInt(x.addr!)) - Number(BigInt(g.addr!));
      if (rnd(3) && from >= 0)
        Object.assign(x, { offset: g.offset === null || from >= g.fileSize ? null : g.offset + from });
      if (zero) x.offset = null;
      return { ...x, fileSize: x.offset === null ? 0 : x.size, segment: mach ? names[rnd(3)]! : null };
    });
    const s = { segments, sections } as unknown as LayoutSlice;
    const what = () => JSON.stringify(s);
    const find = offsetFinder(s);
    const at = new Set<number | null>();
    for (let a = 0n; a < 70n; a++) {
      const got = addressToOffset(s, a);
      assert.deepEqual(got, byRule(s, a), `0x${a.toString(16)} in ${what()}`);
      assert.equal(find(a), got.offset, `0x${a.toString(16)} in ${what()}`);
      at.add(got.offset);
      if (got.region && got.section && got.offset !== null && got.region.offset !== null)
        if (got.offset !== got.region.offset + Number(a - BigInt(got.region.addr!))) partly++;
      if (mach || !got.region || !got.section) continue;
      const places = { segment: place(got.region, a), section: place(got.section, a) };
      if (places.segment !== places.section) elf[got.offset === places.segment ? "segment" : "section"]++;
    }
    for (let o = 0; o < 90; o++) {
      const got = offsetToAddress(s, o);
      assert.equal(got.addr !== null, at.has(o), `file offset ${o} in ${what()}`);
      if (got.addr === null) continue;
      const there = addressToOffset(s, BigInt(got.addr));
      assert.deepEqual([there.offset, there.region], [o, got.region], `file offset ${o} in ${what()}`);
      back++;
    }
  }
  assert.ok(partly > 300 && back > 3000, `${partly} addresses in kept sections, ${back} ways back`);
  assert.ok(elf.segment > 300 && elf.section > 300, `in ELF tables ${JSON.stringify(elf)}`);
});

test("[-rea.tool/address_to_file_offset] 60,000 sections in 60,000 segments, apart or all over each other, are looked up promptly", async () => {
  const N = 60_000;
  // each segment with a section that lies elsewhere than the segment puts it
  const apart = (name: (i: number) => string): MachoSegment[] =>
    Array.from({ length: N }, (_, i) => {
      const at = 0x1000 * (i + 1);
      return [name(i), at, 0x1000, 0x100, 0x20, [["__eh_frame", at + 0x800, 0x20, 0x100 + (i % 7)]]];
    });
  // each around the one before it, with all the sections of those: the last of these lies elsewhere than all put it
  const nested: MachoSegment[] = Array.from({ length: N }, (_, i) => {
    const [at, offset] = [0x10000000 - i * 0x10, 0x100000 - i * 0x10];
    return ["__TEXT", at, 0x20 * (i + 1), offset, 0x20 * (i + 1), [["__text", at, 0x10, i ? offset : 0x900]]];
  });
  await withDir(async (run) => {
    for (const [what, segments, address, offset] of [
      ["names of their own", apart((i) => `S${i}`), 0x1000 * N + 0x81f, 0x100 + ((N - 1) % 7) + 0x1f],
      ["one name", apart(() => "__TEXT"), 0x1000 * N + 0x81f, 0x100 + ((N - 1) % 7) + 0x1f],
      ["nested", nested, 0x10000000 - (N - 1) * 0x10, 0x100000 - (N - 1) * 0x10],
    ] as const) {
      const b = macho([...segments]);
      const r = await prompt(4000, () => run("read.address", b, { address: `0x${address.toString(16)}` }));
      assert.equal(r.data.offset, offset, what);
      const s = layout(b, "macho")[0]!;
      const start = process.cpuUsage();
      const find = offsetFinder(s);
      let found = 0;
      for (const g of s.segments) if (find(BigInt(g.addr!) + 0x801n) !== null) found++;
      const { user, system } = process.cpuUsage(start);
      assert.ok(user + system < 4_000_000 * SLOW, `${what}: ${(user + system) / 1e6} s of processor time`);
      assert.ok(found > N / 2, `${what}: ${found} found`);
    }
  });
});

test("[-RX-1/note-amplification] an exports trie and a wasm section list that multiply stay within a heap of 256 MB", () => {
  // 200 * 200 exports of 4,002 characters from a trie of 330 kB, and 6 million sections of 2 bytes
  const uleb = (v: number) => [(v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, (v >> 14) & 0x7f];
  const node = (child: (i: number) => number) =>
    Buffer.from([0, 200, ...Array.from({ length: 200 }, (_, i) => [i + 1, 0, ...uleb(child(i))]).flat()]);
  const root = 4006;
  const size = 1002;
  const trie = Buffer.concat([
    Buffer.from([0, 1]),
    Buffer.alloc(4000, 0x61),
    Buffer.from([0, ...uleb(root)]),
    node((i) => root + size + i * size),
    ...Array.from({ length: 200 }, (_, a) => node((i) => root + size * 201 + (a * 200 + i) * 3)),
    Buffer.alloc(200 * 200 * 3, Buffer.from([1, 0, 0])),
  ]);
  const head = Buffer.alloc(4096);
  const pad = Math.ceil(trie.length / 4096) * 4096 + 4096;
  const SLICES = 8;
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(SLICES, 4);
  const slices = Array.from({ length: SLICES }, (_, i) => {
    head.writeUInt32BE(0x100000c, 8 + i * 20);
    head.writeUInt32BE(4096 + i * pad, 8 + i * 20 + 8);
    head.writeUInt32BE(48 + trie.length, 8 + i * 20 + 12);
    const b = Buffer.alloc(pad);
    [0xfeedfacf, 0x100000c, 0, 6, 1, 16, 0, 0, 0x80000033, 16, 48, trie.length].forEach((v, k) => {
      b.writeUInt32LE(v, k * 4);
    });
    trie.copy(b, 48);
    return b;
  });
  const wasm = Buffer.concat([Buffer.from("\0asm\x01\0\0\0", "latin1"), Buffer.alloc(12_000_000, Buffer.from([1, 0]))]);
  const ws = mkdtempSync(join(tmpdir(), "reax-honest-"));
  try {
    for (const [op, b, want] of [
      ["inventory.native", Buffer.concat([head, ...slices]), /"coverage":"partial".*names stop here/],
      ["read.address", wasm, /WebAssembly has no load addresses/],
      ["inventory.overview", wasm, /more than 65536 sections; the first 65536 are listed|too many sections/],
    ] as const) {
      writeFileSync(join(ws, "x"), b);
      const args = op === "read.address" ? ["offset=1"] : [];
      const cli = [join(REAX, "bin", "reax.mjs"), "op", op, "path=x", ...args, "--workspace", ws, "--format", "json"];
      const r = spawnSync(process.execPath, ["--max-old-space-size=256", ...cli], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, HOME: ws, USERPROFILE: ws, REAX_HOME: join(ws, "home") },
      });
      assert.equal(r.signal, null, r.stderr.slice(0, 300));
      assert.match(r.stdout + r.stderr, want, op);
    }
    const [cut] = layout(wasm, "wasm");
    assert.equal(cut!.sections.length, 65_536);
    assert.match(cut!.notes.join(), /more than 65536 sections; the first 65536 are listed/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("[-RX-1/coverage-overview] an .eh_frame entry whose range no address space holds is counted, not listed", async () => {
  const f = "hello-x86_64-linux-gnu.2.28-s";
  const intact = (await runOperation("inventory.procedures", { path: f }, { workspace: BIN })) as Result;
  /** The first FDE's start and range fields, which are 4-byte signed numbers. */
  const damaged = (start: number | null, range: number | null) =>
    crafted(f, (b) => {
      let p = Number(b.readBigUInt64LE(elfHeader(b, ".eh_frame") + 24));
      while (b.readUInt32LE(p + 4) === 0) p += 4 + b.readUInt32LE(p);
      if (start !== null) b.writeInt32LE(start, p + 8);
      if (range !== null) b.writeInt32LE(range, p + 12);
    });
  await withDir(async (run) => {
    for (const b of [damaged(-0x7ff00000, null), damaged(null, -16), damaged(0x7ff00000, -16)]) {
      const r = await run("inventory.procedures", b);
      assert.deepEqual([r.data.page.total, r.coverage], [intact.data.page.total - 1, "partial"]);
      assert.match(r.limitations.join("\n"), /1 entries of \.eh_frame give a range outside the address space/);
      for (const p of r.data.items) assert.ok(/^0x[0-9a-f]+$/.test(p.addr) && p.size >= 0, JSON.stringify(p));
      assert.equal((await run("read.symbol", b, { address: "0x1001580" })).coverage, "partial");
    }
  });
});

test("[-RX-1/macho-bounds] a universal header that lists no slices, or more than 64, is refused with the count", async () => {
  const fat = (n: number) => {
    const b = Buffer.alloc(4096 + n * 64);
    b.writeUInt32BE(0xcafebabe, 0);
    b.writeUInt32BE(n, 4);
    for (let i = 0; i < n; i++) {
      b.writeUInt32BE(4096 + i * 64, 8 + i * 20 + 8);
      b.writeUInt32BE(64, 8 + i * 20 + 12);
      b.writeUInt32LE(0xfeedfacf, 4096 + i * 64);
    }
    return b;
  };
  assert.equal(layout(fat(64), "macho-fat").length, 64);
  for (const n of [0, 65])
    assert.throws(() => layout(fat(n), "macho-fat"), { message: `the header lists ${n} slices` });
  await withDir(async (run) => {
    for (const op of [
      "inventory.native",
      "inventory.overview",
      "inventory.segments",
      "inventory.macho",
      "inventory.go",
    ])
      await assert.rejects(
        run(op, fat(0)),
        (e) => isCoreError(e, "bad_request") && /the header lists 0 slices/.test(JSON.stringify(e.detail)),
        op,
      );
  });
});

test("[-RX-1/coverage-overview] a PE file cut inside its headers gives a partial result or a stated refusal, never an internal error", async () => {
  const b = readFileSync(join(BIN, EXE));
  const { at } = pe(b);
  // the file ends where its optional header does, so nothing follows the directories
  await withDir(async (run) => {
    for (const op of ["inventory.pe", "inventory.resources", "inventory.symbols"]) {
      const whole = await run(op, b);
      let partial = 0;
      for (let end = at; end <= at + 24 + 240; end++) {
        const r = await attempt(() => run(op, b.subarray(0, end)), `${op} cut at ${end}`);
        if (r?.coverage === "partial") partial++;
        else if (r) assert.deepEqual(facts(op, r.data), facts(op, whole.data), `${op} cut at ${end}`);
      }
      assert.ok(partial > 20, `${op}: ${partial} partial results`);
    }
  });
});

test("[-RX-1/note-amplification] ELF version records that share one list are read up to one cap for all of them", async () => {
  // 2,000 records that each list the same 60,000 versions
  const n = 2000;
  const count = 60_000;
  const records = Buffer.alloc((n + count) * 16);
  for (let i = 0; i < n; i++) {
    records.writeUInt16LE(count, i * 16 + 2);
    records.writeUInt32LE((n - i) * 16, i * 16 + 8);
    records.writeUInt32LE(16, i * 16 + 12);
  }
  for (let i = 0; i < count; i++) records.writeUInt32LE(16, (n + i) * 16 + 12);
  const b = Buffer.concat([sectionsElf(2, 0n, 1), records]);
  const at = b.length - records.length;
  b.writeUInt32LE(0x6fffffff, 64 + 64 + 4); // the version of each symbol
  b.writeUInt32LE(0x6ffffffe, 64 + 128 + 4); // the versions needed
  b.writeBigUInt64LE(BigInt(at), 64 + 128 + 24);
  b.writeBigUInt64LE(BigInt(records.length), 64 + 128 + 32);
  await withDir(async (run) => {
    await prompt(1000, () => run("inventory.symbols", b));
  });
});

test("[-RX-1/coverage-overview] a wasm name longer than its section is not read from what follows it", async () => {
  const b = Buffer.concat([
    Buffer.from("\0asm\x01\0\0\0", "latin1"),
    Buffer.from([7, 3, 1, 100, 0x61]), // one export, whose name of 100 bytes has 1 in the section
    Buffer.from([0, 0x7f, 1, 0x63]),
    Buffer.alloc(0x7d, 0x62),
  ]);
  await withDir(async (run) => {
    const r = await run("inventory.symbols", b);
    assert.deepEqual([r.data.items, r.coverage], [[], "partial"]);
    assert.match(r.limitations.join("\n"), /section EXPORT could not be read to its end: a name runs past its table/);
  });
});

test("[-RX-1/coverage-overview] names the target chooses for keys are kept, __proto__ included, and a repeated version key is reported", async () => {
  const align = (b: Buffer) => Buffer.concat([b, Buffer.alloc(-b.length & 3)]);
  /** A VERSIONINFO node: its key, its value and its children. */
  const node = (key: string, value: Buffer, text: boolean, children: Buffer[] = []): Buffer => {
    const head = Buffer.alloc(6);
    const start = align(Buffer.concat([head, Buffer.from(`${key}\0`, "utf16le")]));
    const b = Buffer.concat([children.length ? align(Buffer.concat([start, value])) : Buffer.concat([start, value])]);
    const out = Buffer.concat([b, ...children.map(align)]);
    out.writeUInt16LE(out.length, 0);
    out.writeUInt16LE(text ? value.length / 2 : value.length, 2);
    out.writeUInt16LE(text ? 1 : 0, 4);
    return out;
  };
  const none = Buffer.alloc(0);
  const strings = (table: string, kv: [string, string][]) =>
    node(
      table,
      none,
      true,
      kv.map(([k, v]) => node(k, Buffer.from(`${v}\0`, "utf16le"), true)),
    );
  const version = (tables: Buffer[]) => {
    const data = node("VS_VERSION_INFO", Buffer.alloc(52), false, [node("StringFileInfo", none, true, tables)]);
    return grownPe(
      EXE,
      2,
      resourceTree(
        16,
        1,
        () => 1,
        data.length,
        () => data,
      ),
    );
  };
  const ws = mkdtempSync(join(tmpdir(), "reax-honest-"));
  const json = (op: string, b: Buffer): Result => {
    writeFileSync(join(ws, "x"), b);
    const cli = [join(REAX, "bin", "reax.mjs"), "op", op, "path=x", "--workspace", ws, "--format", "json"];
    const env = { ...process.env, HOME: ws, USERPROFILE: ws, REAX_HOME: join(ws, "home") };
    const r = spawnSync(process.execPath, cli, { encoding: "utf8", timeout: 60_000, env });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as Result;
  };
  try {
    const kept = json(
      "inventory.resources",
      version([
        strings("040904b0", [
          ["__proto__", "hidden"],
          ["Comments", "same"],
          ["Comments", "same"],
        ]),
        strings("__proto__", [["constructor", "c"]]),
      ]),
    );
    assert.equal(kept.coverage, "complete", kept.limitations.join());
    assert.deepEqual(
      Object.entries(kept.data.version.strings).map(([t, kv]) => [t, Object.entries(kv as object)]),
      [
        [
          "040904b0",
          [
            ["__proto__", "hidden"],
            ["Comments", "same"],
          ],
        ],
        ["__proto__", [["constructor", "c"]]],
      ],
    );
    const twice = json(
      "inventory.resources",
      version([
        strings("040904b0", [
          ["A", "1"],
          ["B", "2"],
          ["A", "3"],
        ]),
        strings("040904b0", [
          ["B", "4"],
          ["C", "5"],
        ]),
      ]),
    );
    assert.equal(twice.coverage, "partial");
    assert.deepEqual(twice.data.version.strings, { "040904b0": { A: "3", B: "4", C: "5" } });
    assert.match(twice.limitations.join(), /2 version strings repeat a key with another value; the last value/);

    // a safetensors file's data types
    const header = Buffer.from(
      `{${["__proto__", "constructor", "constructor"].map((t, i) => `"t${i}":{"dtype":"${t}","shape":[],"data_offsets":[0,0]}`).join()}}`,
    );
    const size = Buffer.alloc(8);
    size.writeUInt32LE(header.length);
    const model = json("inventory.model", Buffer.concat([size, header]));
    assert.deepEqual(Object.entries(model.data.types), [
      ["__proto__", 1],
      ["constructor", 2],
    ]);
    assert.equal(model.data.problems.filter((p: string) => /unknown dtype/.test(p)).length, 3);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("[-RX-1/note-amplification] a safetensors shape is multiplied only when it is at most 64 whole numbers; other tensors are problems that the totals leave out", async () => {
  const many = (text: string, n: number) => Array(n).fill(text).join();
  const file = (shapes: string[]) => {
    const t = shapes.map((s, i) => `"bad${i}":{"dtype":"U8","shape":[${s}],"data_offsets":[0,0]}`);
    const json = Buffer.from(`{"ok":{"dtype":"U8","shape":[2,3],"data_offsets":[0,6]},${t.join()}}`);
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(json.length));
    return Buffer.concat([size, json, Buffer.alloc(6)]);
  };
  await withDir(async (run) => {
    for (const [shapes, problem] of [
      [[many("9007199254740991", 50_000)], /^tensor bad0: 50000 dimensions \(limit 64\)$/],
      [Array(2000).fill(many("1e308", 64)), /^tensor bad0: not .*whole numbers/],
      [[many("1", 65)], /^tensor bad0: 65 dimensions/],
      [["-1"], /whole numbers/],
      [["1.5"], /whole numbers/],
      [['"2"'], /whole numbers/],
      [["[2]"], /whole numbers/],
    ] as [string[], RegExp][]) {
      const r = await prompt(2000, () => run("inventory.model", file(shapes)));
      assert.equal(r.coverage, "partial");
      assert.deepEqual(r.limitations, [
        `tensors not read (see problems), and not counted in tensorCount or parameters: ${shapes.length}`,
      ]);
      assert.match(r.data.problems[0], problem);
      assert.deepEqual([r.data.tensorCount, r.data.parameters, r.data.items.length], [1, "6", 1]);
    }
    const most = await run("inventory.model", file([many("1", 64)]));
    assert.deepEqual([most.coverage, most.data.tensorCount, most.data.parameters], ["complete", 2, "7"]);
  });
});
