// inventory.segments, read.address and read.entropy against answer keys from independent tools
// (bench/oracle/layout.json from llvm-readobj 18, bench/oracle/entropy.json from Python), written
// by scripts/oracle.ts and re-derived in CI's fixtures job.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { OBJECT_FIXTURE } from "../scripts/extra-fixtures.ts";
import { runOperation } from "../src/ops/registry.ts";
import type { LayoutSlice, Region } from "../src/readers/layout.ts";
import { asDsym, macho } from "./debug-only.ts";
import { DATA, EXEC, elf, FUNC, REL, TLS } from "./elf-file.ts";
import { SLOW } from "./slow.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
type Rec = Record<string, string | number>;
const LAYOUT = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "layout.json"), "utf8")).files as Record<
  string,
  { format: string; bases: number[]; slices: { arch: string; sections: Rec[]; segments: Rec[] }[] }
>;
const ENTROPY = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "entropy.json"), "utf8")).files as Record<
  string,
  { size: number; entropy: number; blocks: number[]; sections: [string, number][][] }
>;
const ctx = { workspace: BIN };
const refused = (e: unknown) => isCoreError(e) && e.code === "bad_request";

const segs = async (path: string, workspace = BIN) =>
  (await runOperation("inventory.segments", { path }, { workspace })) as {
    data: { format: string; slices: LayoutSlice[] };
    coverage: string;
    limitations: string[];
  };

const prot = (p: number) => `${p & 1 ? "r" : "-"}${p & 2 ? "w" : "-"}${p & 4 ? "x" : "-"}`;

/** reax's regions in the shape of llvm-readobj's fields, for one format. A region with no bytes in
 * the file has offset null in reax, so the key's offset is not compared for it. */
function asKey(format: string, s: LayoutSlice, base: number): { sections: Rec[]; segments: Rec[] } {
  const sec = (g: Region): Rec => {
    switch (format) {
      case "elf":
        return { name: g.name, type: g.type, flags: g.flags, addr: g.addr!, offset: g.offset ?? -1, size: g.size };
      case "pe":
        return {
          name: g.name,
          rva: `0x${(BigInt(g.addr!) - BigInt(s.imageBase!)).toString(16)}`,
          vsize: g.size,
          rawSize: g.fileSize,
          rawPtr: g.offset ?? -1,
          flags: g.flags,
        };
      case "wasm":
        return { type: g.type, size: g.size, offset: g.offset!, ...(g.type === 0 ? { name: g.name } : {}) };
      default:
        return {
          name: g.name,
          segment: g.segment!,
          addr: g.addr!,
          size: g.size,
          offset: g.offset === null ? -1 : g.offset - base,
          type: g.type,
          attributes: g.flags,
        };
    }
  };
  const seg = (g: Region): Rec =>
    format === "elf"
      ? { type: g.type, offset: g.offset ?? -1, addr: g.addr!, fileSize: g.fileSize, size: g.size, flags: g.flags }
      : {
          name: g.name,
          addr: g.addr!,
          size: g.size,
          fileoff: g.offset === null ? -1 : g.offset - base,
          filesize: g.fileSize,
          maxprot: prot(g.type),
          initprot: g.perms!,
        };
  return { sections: s.sections.map(sec), segments: s.segments.map(seg) };
}

/** The key with the offsets reax reports as null (no bytes in the file) set to -1 too. */
function keyed(format: string, k: { sections: Rec[]; segments: Rec[] }): { sections: Rec[]; segments: Rec[] } {
  const sections = k.sections.map((r) => {
    if (format === "elf" && r.type === 8) return { ...r, offset: -1 };
    if (format === "pe" && r.rawSize === 0) return { ...r, rawPtr: -1 };
    if ((format === "macho" || format === "macho-fat") && [1, 12, 18].includes(Number(r.type)))
      return { ...r, offset: -1 };
    return r;
  });
  const segments = k.segments.map((r) => {
    if (format === "elf" && r.fileSize === 0) return { ...r, offset: -1 };
    if ((format === "macho" || format === "macho-fat") && r.filesize === 0) return { ...r, fileoff: -1 };
    return r;
  });
  return { sections, segments };
}

test("[+rea.tool/list_segments] [+rea.tool/inspect_binary_layout] every slice's sections and segments equal llvm-readobj's, for ELF, PE, Mach-O (thin and universal) and wasm", async () => {
  let regions = 0;
  for (const [file, key] of Object.entries(LAYOUT)) {
    const r = await segs(file);
    assert.equal(r.data.format, key.format, file);
    assert.equal(r.data.slices.length, key.slices.length, `${file}: slices`);
    for (const [i, s] of r.data.slices.entries()) {
      const k = key.slices[i]!;
      assert.equal(s.arch, k.arch, `${file}: arch`);
      assert.equal(s.base, key.bases[i] ?? 0, `${file}: slice base`);
      const got = asKey(key.format, s, s.base);
      const want = keyed(key.format, k);
      assert.deepStrictEqual(got.sections, want.sections, `${file} ${s.arch}: sections`);
      assert.deepStrictEqual(got.segments, want.segments, `${file} ${s.arch}: segments`);
      regions += got.sections.length + got.segments.length;
    }
    assert.equal(r.coverage, "complete", `${file}: ${r.limitations.join("; ")}`);
  }
  assert.equal(Object.keys(LAYOUT).length, 17);
  assert.ok(regions > 300, `${regions} regions compared`);
});

test("[-rea.tool/list_segments] [-rea.tool/inspect_binary_layout] a file that is not a binary is refused; a cut section table is reported, not hidden", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-layout-"));
  try {
    writeFileSync(join(dir, "notes.txt"), "just text\n");
    await assert.rejects(runOperation("inventory.segments", { path: "notes.txt" }, { workspace: dir }), refused);
    await assert.rejects(runOperation("inventory.segments", { path: "." }, ctx), refused);
    // keep the headers and four section headers, cut the rest
    const elf = readFileSync(join(BIN, "lib-x86_64-linux-gnu.2.28-s.so"));
    const shoff = Number(elf.readBigUInt64LE(40));
    writeFileSync(join(dir, "cut.so"), elf.subarray(0, shoff + 4 * 64 + 10));
    const r = await segs("cut.so", dir);
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join(" "), /section table is cut after 4 of 17/);
    assert.equal(r.data.slices[0]!.sections.length, 4);
    assert.equal(r.data.slices[0]!.segments.length, 9, "the program headers are whole");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[+rea.tool/address_to_file_offset] each section's start address maps to its file offset and back, as llvm-readobj places them", async () => {
  let checked = 0;
  for (const [file, key] of Object.entries(LAYOUT)) {
    if (key.format === "wasm") continue;
    const inv = await segs(file);
    for (const [i, s] of inv.data.slices.entries()) {
      for (const [j, g] of s.sections.entries()) {
        // allocated sections with bytes in the file: ELF SHF_ALLOC, every PE and Mach-O section
        if (g.offset === null || g.fileSize === 0 || g.addr === null) continue;
        if (key.format === "elf" && (g.flags & 2) === 0) continue;
        const k = key.slices[i]!.sections[j]!;
        const wantOffset =
          key.format === "elf"
            ? Number(k.offset)
            : key.format === "pe"
              ? Number(k.rawPtr)
              : key.bases[i]! + Number(k.offset);
        const there = (await runOperation("read.address", { path: file, address: g.addr, arch: s.arch }, ctx)).data as {
          offset: number;
          section: string;
        };
        assert.equal(there.offset, wantOffset, `${file} ${s.arch} ${g.name}`);
        const back = (await runOperation("read.address", { path: file, offset: wantOffset, arch: s.arch }, ctx))
          .data as {
          address: string;
        };
        assert.equal(back.address, g.addr, `${file} ${s.arch} ${g.name} back`);
        checked++;
      }
    }
  }
  assert.ok(checked > 150, `${checked} sections mapped`);
});

test("[-rea.tool/address_to_file_offset] memory-only and unmapped addresses say why; wasm, bad input and unknown slices are refused", async () => {
  const so = "lib-x86_64-linux-gnu.2.28-s.so";
  // the last PT_LOAD holds 216 bytes in the file and 2736 in memory: its tail is .bss
  const bss = (await runOperation("read.address", { path: so, address: "0x2650" }, ctx)).data as {
    offset: number | null;
    why: string;
  };
  assert.equal(bss.offset, null);
  assert.match(bss.why, /only in memory/);
  const none = (await runOperation("read.address", { path: so, address: "0x7fffffff0000" }, ctx)).data as {
    offset: null;
    why: string;
  };
  assert.match(none.why, /no segment loads/);
  for (const bad of [
    { path: so },
    { path: so, address: "0x10", offset: 1 },
    { path: so, address: "zz" },
    { path: so, address: "0x10", arch: "mips" },
    { path: "lib-wasm32-freestanding-s.wasm", offset: 10 },
  ])
    await assert.rejects(runOperation("read.address", bad, ctx), refused, JSON.stringify(bad));
});

/** The sections of the object file, as GNU readelf lists them. */
const OBJECT = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "functions.json"), "utf8")).files[OBJECT_FIXTURE]
  .sections as { name: string; type: string; flags: string; offset: number; size: number }[];
const LOADED = OBJECT.filter((s) => s.flags.includes("A"));
const NOTE = "this is an object file: an address is an offset in its section";
const LEFT_OUT = `${NOTE}; sections that are not loaded are left out`;

/** read.address on the object file, or on given bytes: what it answers, its coverage and limitations. */
async function place(args: { address?: string; offset?: number; arch?: string }, b?: Buffer) {
  const workspace = b ? mkdtempSync(join(tmpdir(), "reax-place-")) : join(REAX, "fixtures", "extra");
  try {
    if (b) writeFileSync(join(workspace, OBJECT_FIXTURE), b);
    const r = await runOperation("read.address", { path: OBJECT_FIXTURE, ...args }, { workspace });
    const d = r.data as Record<string, string | number | null>;
    return { answer: [d.address, d.offset, d.section, d.why], coverage: r.coverage, limitations: r.limitations };
  } finally {
    if (b) rmSync(workspace, { recursive: true, force: true });
  }
}

test("[+RX-1/object-files] [+rea.tool/address_to_file_offset] in an object file an address that one loaded section has is an offset in it, and a file offset is given as the offset in its section, as readelf places them", async () => {
  const [longest, next] = LOADED.toSorted((a, b) => b.size - a.size) as [(typeof OBJECT)[0], (typeof OBJECT)[0]];
  for (const a of [next.size, longest.size - 1])
    assert.deepEqual(await place({ address: `0x${a.toString(16)}` }), {
      answer: [`0x${a.toString(16)}`, longest.offset + a, longest.name, null],
      coverage: "complete",
      limitations: [LEFT_OUT],
    });
  const past = `0x${longest.size.toString(16)}`;
  assert.deepEqual((await place({ address: past })).answer, [past, null, null, "no loaded section is that long"]);
  const inFile = OBJECT.filter((s) => s.size > 0 && s.type !== "NOBITS");
  assert.ok(inFile.length > 10, `${inFile.length} sections with bytes`);
  for (const s of inFile)
    for (const at of [0, s.size - 1])
      assert.deepEqual(await place({ offset: s.offset + at }), {
        answer: [`0x${at.toString(16)}`, s.offset + at, s.name, null],
        coverage: "complete",
        limitations: [NOTE],
      });
  assert.deepEqual((await place({ offset: 5 })).answer, [null, 5, null, "no section holds this offset"]);
});

test("[-RX-1/object-files] [-rea.tool/address_to_file_offset] an address that several loaded sections of an object file have is given to none: the first 20 are named, those with code first, with its file offset in each, and the result is partial", async () => {
  const have = LOADED.filter((s) => s.size > 4);
  const code = (s: { flags: string }) => s.flags.includes("X");
  const list = [...have.filter(code), ...have.filter((s) => !code(s))].map(
    (s) => `${s.name} (${s.type === "NOBITS" ? "no bytes in the file" : `file offset ${s.offset + 4}`})`,
  );
  assert.ok(have.length > 5 && have.some((s) => s.type === "NOBITS"), "the object file has such an address");
  assert.deepEqual(await place({ address: "0x4" }), {
    answer: ["0x4", null, null, `${have.length} sections have it`],
    coverage: "partial",
    limitations: [
      `0x4 is an offset in a section, and ${have.length} sections have it: ${list.join(", ")}; none is picked`,
      LEFT_OUT,
    ],
  });
  // 22 sections of data, then one of code
  const data = Array.from({ length: 22 }, (_, i) => ({ name: `.d${i}`, flags: 2, data: Buffer.alloc(8) }));
  const [many] = (
    await place({ address: "0" }, elf(REL, [...data, { name: ".code", flags: 6, data: Buffer.alloc(8) }]))
  ).limitations;
  assert.match(many!, /and 23 sections have it: \.code \(file offset \d+\), \.d0 \(/);
  assert.match(many!, / \.d18 \(file offset \d+\), and 3 more; none is picked$/);
  // a section that says it is longer than the file, and two that share bytes of it
  const long = { name: ".long", flags: 2, offset: 64, size: 0x10000 };
  const cut = await place({ address: "0xffff" }, elf(REL, [long]));
  assert.deepEqual(cut.answer, ["0xffff", null, ".long", ".long has no bytes in the file there"]);
  const shared = [long, { name: ".b", flags: 2, offset: 80, size: 16 }];
  const both = await place({ offset: 84 }, elf(REL, shared));
  assert.deepEqual([both.answer, both.coverage], [[null, 84, null, "2 sections have it"], "partial"]);
  assert.equal(
    both.limitations[0],
    "file offset 84 is in 2 sections: .long (0x14 in it), .b (0x4 in it); none is picked",
  );
  // a linked file has its addresses: none of this is said of it
  const linked = await place({ address: "0x1004" }, elf(EXEC, [{ ...long, addr: 0x1000n }]));
  assert.deepEqual([linked.answer, linked.limitations], [["0x1004", 68, ".long", null], []]);
});

/** The file with program headers after its end, each as type, file offset, address, bytes in the file and in memory. */
function withSegments(b: Buffer, segments: [number, number, number, number, number][]): Buffer {
  const out = Buffer.concat([b, Buffer.alloc(segments.length * 56)]);
  out.writeBigUInt64LE(BigInt(b.length), 32);
  out.writeUInt16LE(56, 54);
  out.writeUInt16LE(segments.length, 56);
  segments.forEach(([type, offset, addr, fileSize, size], i) => {
    const o = b.length + i * 56;
    out.writeUInt32LE(type, o);
    out.writeUInt32LE(6, o + 4);
    [offset, addr, addr, fileSize, size].forEach((v, k) => {
      out.writeBigUInt64LE(BigInt(v), o + 8 + k * 8);
    });
  });
  return out;
}

const NOBITS = 8;
/** A linked library that is loaded at the addresses of its file offsets: thread storage (.tdata, then .tbss without
 * bytes), .init_array at the address of .tbss, .text, and .comment, which is not loaded. */
function threadLibrary() {
  const [tdata, init, text, comment] = [0, 16, 32, 48].map((n) => 64 + 9 * 64 + n) as [number, number, number, number];
  const b = elf(
    3,
    [
      { name: ".tdata", flags: 0x403, addr: BigInt(tdata), data: Buffer.alloc(16, 1) },
      { name: ".tbss", type: NOBITS, flags: 0x403, addr: BigInt(init), size: 0x100 },
      { name: ".init_array", type: 14, flags: 3, addr: BigInt(init), data: Buffer.alloc(16, 2) },
      { name: ".text", flags: 6, addr: BigInt(text), data: Buffer.alloc(16, 0xc3) },
      { name: ".comment", flags: 0x30, data: Buffer.alloc(0x60, 0x41) },
    ],
    [
      { name: "first", type: TLS, value: 4, size: 4, section: 1 },
      { name: "second", type: TLS, value: 0x20, size: 4, section: 2 },
      { name: "remark", type: DATA, value: 0, size: 0x60, section: 5 },
      { name: "called", type: FUNC, value: text, size: 16, section: 2 },
    ],
  );
  const file = withSegments(b, [
    [1, 0, 0, comment, comment],
    [7, tdata, tdata, 16, 0x110],
  ]);
  return { file, tdata, init, text, comment };
}

test("[+rea.tool/address_to_file_offset] the section named for an address is the loaded one that has it, at its first byte and its last, as llvm-readobj lists them; .init_array has the address it shares with .tbss", async () => {
  let checked = 0;
  for (const [file, key] of Object.entries(LAYOUT).filter(([, k]) => k.format === "elf"))
    for (const s of key.slices[0]!.sections) {
      const size = Number(s.size);
      if (!(Number(s.flags) & 2) || size === 0 || (s.type === NOBITS && Number(s.flags) & 0x400)) continue;
      for (const a of [BigInt(s.addr!), BigInt(s.addr!) + BigInt(size - 1)]) {
        const r = await runOperation("read.address", { path: file, address: `0x${a.toString(16)}` }, ctx);
        assert.equal((r.data as { section: string }).section, s.name, `${file} 0x${a.toString(16)}`);
        checked++;
      }
    }
  assert.ok(checked > 100, `${checked} addresses`);
  const { file, tdata, init, text } = threadLibrary();
  for (const [a, section] of [
    [tdata, ".tdata"],
    [init, ".init_array"],
    [init + 15, ".init_array"],
    [text, ".text"],
  ] as const) {
    const at = `0x${a.toString(16)}`;
    const want = { answer: [at, a, section, null], coverage: "complete", limitations: [] };
    assert.deepEqual(await place({ address: at }, file), want);
    assert.deepEqual(await place({ offset: a }, file), want);
  }
});

test("[-rea.tool/address_to_file_offset] no section is named for an address that only an unloaded section or .tbss lists, nor for the header of a dSYM, which has no bytes of its program's sections", async () => {
  const so = "lib-x86_64-linux-gnu.2.28-s.so";
  const head = (await runOperation("read.address", { path: so, address: "0x10" }, ctx)).data;
  const loaded = { file: so, arch: "x86_64", address: "0x10", offset: 16, segment: "PT_LOAD" };
  assert.deepEqual(head, { ...loaded, section: null, why: null });
  const { file, comment } = threadLibrary();
  assert.deepEqual((await place({ address: "0x10" }, file)).answer, ["0x10", 16, null, null]);
  const why = "no segment loads this address";
  const past = `0x${comment.toString(16)}`; // .tbss is long enough to have it; what is loaded ends before it
  assert.deepEqual((await place({ address: past }, file)).answer, [past, null, null, why]);
  const unloaded = [null, comment, ".comment", "no segment loads this offset"];
  assert.deepEqual((await place({ offset: comment }, file)).answer, unloaded);
  // without program headers the loaded sections say what is where, and .comment is none
  const bare = elf(EXEC, [{ name: ".comment", flags: 0x30, data: Buffer.alloc(32) }]);
  assert.deepEqual((await place({ address: "0x10" }, bare)).answer, ["0x10", null, null, why]);
  const at = Number(bare.readBigUInt64LE(64 + 64 + 24));
  assert.deepEqual((await place({ offset: at }, bare)).answer, [null, at, ".comment", "no segment loads this offset"]);
  // a dSYM: its program's __TEXT without bytes in the file, and __DWARF
  const dsym = Buffer.alloc(0x200);
  dsym.set([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1, 3, 0, 0, 0, 10, 0, 0, 0, 2, 0, 0, 0, 0x30, 1]);
  const segment = (o: number, name: string, section: string, addr: bigint, offset: number) => {
    dsym.writeUInt32LE(0x19, o);
    dsym.writeUInt32LE(152, o + 4);
    dsym.write(name, o + 8);
    [addr, 0x1000n, BigInt(offset), offset ? 0x40n : 0n].forEach((v, k) => {
      dsym.writeBigUInt64LE(v, o + 24 + k * 8);
    });
    dsym.writeUInt32LE(1, o + 64);
    dsym.write(section, o + 72);
    dsym.write(name, o + 88);
    dsym.writeBigUInt64LE(addr, o + 104);
    dsym.writeBigUInt64LE(0x40n, o + 112);
    dsym.writeUInt32LE(offset, o + 120);
  };
  segment(32, "__TEXT", "__text", 0x1000n, 0);
  segment(184, "__DWARF", "__debug_str", 0x2000n, 0x180);
  assert.deepEqual((await place({ offset: 0x20 }, dsym)).answer, [null, 0x20, null, "no segment loads this offset"]);
  assert.deepEqual((await place({ offset: 0x181 }, dsym)).answer, ["0x2001", 0x181, "__debug_str", null]);
  const memory = "__TEXT holds it only in memory (no bytes in the file)";
  assert.deepEqual((await place({ address: "0x1001" }, dsym)).answer, ["0x1001", null, "__text", memory]);
});

const IN_MEMORY = "holds it only in memory (no bytes in the file)";
const NO_OFFSET = "no segment loads this offset";

test("[+rea.tool/address_to_file_offset] in a file that keeps few of its program's sections an address is where the section's own bytes are: __eh_frame of a dSYM, and the notes of an ELF file", async () => {
  let checked = 0;
  for (const [file, key] of Object.entries(LAYOUT)) {
    if (!key.format.startsWith("macho")) continue;
    const b = Buffer.from(readFileSync(join(BIN, file)));
    key.bases.forEach((base, i) => {
      asDsym(b.subarray(base, key.bases[i + 1])).copy(b, base);
    });
    // llvm-readobj's sections of the program: of these the dSYM has the bytes of __eh_frame, at the same offset here
    for (const [i, { arch, sections }] of key.slices.entries()) {
      for (const x of sections)
        for (const d of [0, Number(x.size) - 1]) {
          const at = `0x${(BigInt(x.addr!) + BigInt(d)).toString(16)}`;
          const there = await place({ address: at, arch }, b);
          if (x.name === "__eh_frame") {
            const offset = key.bases[i]! + Number(x.offset) + d;
            assert.deepEqual(there.answer, [at, offset, x.name, null], `${file} ${arch} ${at}`);
            assert.deepEqual((await place({ offset, arch }, b)).answer, there.answer, `${file} ${arch} ${offset}`);
            checked++;
          } else assert.deepEqual(there.answer, [at, null, x.name, `${x.segment} ${IN_MEMORY}`], `${file} ${at}`);
        }
      // the start of the program, where its header is, is in none of them
      const start = `0x${file.startsWith("lib") ? "0" : "100000000"}`;
      assert.deepEqual((await place({ address: start, arch }, b)).answer, [start, null, null, `__TEXT ${IN_MEMORY}`]);
    }
  }
  assert.ok(checked >= 8, `${checked} addresses of __eh_frame`);
  // objcopy --only-keep-debug leaves the first PT_LOAD its bytes up to the end of the notes; .interp lies there
  const note = 64 + 7 * 64;
  const elfFile = withSegments(
    elf(EXEC, [
      { name: ".interp", type: NOBITS, addr: BigInt(note - 32), size: 28 },
      { name: ".note.ABI-tag", type: 7, addr: BigInt(note), data: Buffer.alloc(32, 7) },
      { name: ".text", type: NOBITS, flags: 6, addr: BigInt(note + 64), size: 64 },
    ]),
    [[1, 0, 0, note + 32, 0x1000]],
  );
  for (const d of [0, 31]) {
    const at = `0x${(note + d).toString(16)}`;
    assert.deepEqual((await place({ address: at }, elfFile)).answer, [at, note + d, ".note.ABI-tag", null]);
    assert.deepEqual((await place({ offset: note + d }, elfFile)).answer, [at, note + d, ".note.ABI-tag", null]);
  }
  for (const [offset, section] of [
    [0, null],
    [note - 32, ".interp"],
    [note - 5, ".interp"],
    [note - 1, null],
  ] as const) {
    const at = `0x${offset.toString(16)}`;
    assert.deepEqual((await place({ address: at }, elfFile)).answer, [at, null, section, `PT_LOAD ${IN_MEMORY}`]);
    assert.deepEqual((await place({ offset }, elfFile)).answer, [null, offset, null, NO_OFFSET]);
  }
});

test("[+rea.tool/address_to_file_offset] in an ELF file that has the bytes of a loaded section, not only of notes, an address is where its segment puts it, also when the header of a section says otherwise: one that names a copy of its bytes, one added by objcopy, .bss before .text", async () => {
  const at = 64 + 7 * 64; // where the first of three sections is, each of 32 bytes
  const end = at + 64;
  const data = Buffer.alloc(32, 0x61);
  for (const [base, first, third] of [
    [0x1ff000, { name: ".dynstr", type: 3, offset: end, data }, { name: ".copy", data }],
    // objcopy gives it the address 0, where the first segment of a library starts
    [0, { name: ".note", type: 7, data }, { name: ".extra", addr: 0n, data }],
    [0x10000, { name: ".bss", type: NOBITS, flags: 3, data: Buffer.alloc(32) }, { name: ".copy", data }],
  ] as const) {
    const text = { name: ".text", flags: 6, addr: BigInt(base + at + 32), data };
    const sections = [{ ...first, addr: BigInt(base + at) }, text, third];
    const b = withSegments(elf(EXEC, sections), [[1, 0, base, end, 0x1000]]);
    for (const [offset, section] of [
      [0, base ? null : ".extra"],
      [64, null],
      [at, first.name],
      [at + 31, first.name],
      [at + 32, ".text"],
      [end - 1, ".text"],
    ] as const) {
      const address = `0x${(base + offset).toString(16)}`;
      const want = { answer: [address, offset, section, null], coverage: "complete", limitations: [] };
      assert.deepEqual(await place({ address }, b), want, first.name);
      assert.equal((await place({ offset }, b)).answer[0], address, `${first.name}: file offset ${offset}`);
    }
    const past = `0x${(base + end).toString(16)}`;
    assert.deepEqual((await place({ address: past }, b)).answer, [past, null, null, `PT_LOAD ${IN_MEMORY}`]);
    assert.equal((await place({ offset: end }, b)).answer[0], null, `${first.name}: the bytes after the segment`);
  }
});

test("[-rea.tool/address_to_file_offset] an address is in no section of a segment that does not load it, as in a Go program for macOS, whose __DWARF is not loaded and lists the addresses of __LINKEDIT", async () => {
  const b = macho([
    ["__TEXT", 0x100000000n, 0x4000, 0, 0x4000, [["__text", 0x100001000n, 0x1000, 0x1000]]],
    ["__LINKEDIT", 0x100004000n, 0x4000, 0x5000, 0x3000],
    ["__DWARF", 0, 0, 0x4000, 0x1000, [["__zdebug_line", 0x100004000n, 0x1000, 0x4000]]],
  ]);
  for (const d of [0, 0xfff]) {
    const at = `0x${(0x100004000 + d).toString(16)}`;
    assert.deepEqual((await place({ address: at }, b)).answer, [at, 0x5000 + d, null, null]);
    assert.deepEqual((await place({ offset: 0x5000 + d }, b)).answer, [at, 0x5000 + d, null, null]);
    assert.deepEqual((await place({ offset: 0x4000 + d }, b)).answer, [null, 0x4000 + d, "__zdebug_line", NO_OFFSET]);
  }
  assert.deepEqual((await place({ address: "0x100001000" }, b)).answer, ["0x100001000", 0x1000, "__text", null]);
  // the same where __DWARF gives the address its sections start at, and no size
  const placed = macho([
    ["__LINKEDIT", 0x100004000n, 0x4000, 0x5000, 0x3000],
    ["__DWARF", 0x100004000n, 0, 0x4000, 0x1000, [["__zdebug_line", 0x100004000n, 0x1000, 0x4000]]],
  ]);
  assert.deepEqual((await place({ offset: 0x4000 }, placed)).answer, [null, 0x4000, "__zdebug_line", NO_OFFSET]);
});

test("[-rea.tool/address_to_file_offset] each segment is judged by its own sections: two of one name, a name of 16 bytes, no name, sections that overlap or leave their segment, a linker's zeros, and the end of the address space", async () => {
  const LONG = "__SIXTEEN_BYTES_";
  const top = 2n ** 64n - 0x1000n;
  const b = macho([
    // as the segment puts it
    ["__TEXT", 0x1000, 0x1000, 0x400, 0x100, [["__first", 0x1010, 0x10, 0x410]]],
    // of the same name: only one section is kept, of two that have the address 0x3020
    [
      "__TEXT",
      0x3000,
      0x1000,
      0x800,
      0x40,
      [
        ["__gone", 0x3000, 0x80, 0],
        ["__kept", 0x3020, 0x40, 0x800],
      ],
    ],
    // a section that ends past its segment, and past what the segment has in the file
    [LONG, 0x5000, 0x20, 0x900, 0x20, [["__beyond", 0x5010, 0x100, 0x910]]],
    // a zero-filled section in a segment that was rounded up to whole pages
    [
      "__DATA",
      0x6000,
      0x1000,
      0xa00,
      0x100,
      [
        ["__data", 0x6000, 0x20, 0xa00],
        ["__bss", 0x6020, 0x20, 0, 1],
      ],
    ],
    // no name, as in an object file: its sections name others
    ["", 0x7000, 0x1000, 0xb00, 0x100, [["__text", 0x7000, 0x10, 0xb80, 0, "__TEXT"]]],
    ["__TOP", top, 0x1000, 0xc00, 0x10, [["__last", top + 0xff0n, 0x10, 0xc00]]],
  ]);
  for (const [address, offset, section, segment] of [
    [0x1000n, 0x400, null, "__TEXT"],
    [0x1010n, 0x410, "__first", "__TEXT"],
    [0x3000n, null, "__gone", "__TEXT"],
    [0x3020n, 0x800, "__kept", "__TEXT"],
    [0x305fn, 0x83f, "__kept", "__TEXT"],
    [0x3060n, null, "__gone", "__TEXT"],
    [0x3080n, null, null, "__TEXT"],
    [0x5000n, 0x900, null, LONG],
    [0x501fn, 0x91f, "__beyond", LONG],
    [0x5020n, null, null, null],
    [0x6020n, 0xa20, "__bss", "__DATA"],
    [0x7000n, 0xb80, "__text", ""],
    [0x7010n, null, null, ""],
    [top, null, null, "__TOP"],
    [top + 0xfffn, 0xc0f, "__last", "__TOP"],
    [top + 0x1000n, null, null, null],
  ] as const) {
    const at = `0x${address.toString(16)}`;
    const why = offset !== null ? null : segment === null ? "no segment loads this address" : `${segment} ${IN_MEMORY}`;
    assert.deepEqual((await place({ address: at }, b)).answer, [at, offset, section, why]);
    if (offset !== null) assert.equal((await place({ offset }, b)).answer[0], at, `file offset ${offset}`);
  }
  // offsets in the place of a segment that no section of it has, and one that only a section past its segment has
  for (const offset of [0xb00, 0x920]) assert.equal((await place({ offset }, b)).answer[0], null, `${offset}`);
  // a segment said to be past the end of any file: the result says so, and its section still has a place of its own
  const far = macho([["__FAR", 0x1000, 0x1000, top, 0x1000, [["__text", 0x1000, 0x10, 0x400]]]]);
  for (const [address, offset] of [
    ["0x1000", 0x400],
    ["0x1010", null],
  ] as const) {
    const r = await place({ address }, far);
    assert.equal(r.answer[1], offset, address);
    assert.deepEqual(r.limitations, ["segment __FAR offset is 0xfffffffffffff000, larger than any file"]);
    assert.equal(r.coverage, "partial");
  }
});

test("[+rea.tool/procedure_address] [-rea.tool/address_name] a value that is no address is not taken for one: a thread's variable has its offset in the thread's storage, a symbol of an unloaded section its offset there; a function is in the section its address is in", async () => {
  const { file, tdata, text, comment } = threadLibrary();
  const dir = mkdtempSync(join(tmpdir(), "reax-values-"));
  try {
    writeFileSync(join(dir, "lib.so"), file);
    const run = async (op: string, args: object) =>
      // biome-ignore lint/suspicious/noExplicitAny: each operation has its own shape
      (await runOperation(op, { path: "lib.so", ...args }, { workspace: dir })).data as any;
    for (const [name, offset] of [
      ["first", tdata + 4],
      ["second", null],
      ["remark", comment],
      ["called", text],
    ] as const) {
      const r = await run("read.symbol", { name });
      assert.equal(r.symbols[0].offset, offset, name);
      assert.equal(r.procedure?.name ?? null, name === "called" ? name : null, name);
    }
    assert.equal((await run("read.symbol", { address: "0x10" })).label, null, "remark is at no address");
    assert.equal((await run("inventory.procedures", {})).items[0].section, ".text");
    // 200,000 variables of one name and 30,000 program headers: the thread's storage is looked up once, not for each
    const symtab = 64 + 6 * 64;
    const table = Number(file.readBigUInt64LE(symtab + 24));
    const many = Buffer.concat([file, Buffer.alloc(200_000 * 24, file.subarray(table + 24, table + 48))]);
    many.writeBigUInt64LE(BigInt(file.length), symtab + 24);
    many.writeBigUInt64LE(200_000n * 24n, symtab + 32);
    writeFileSync(join(dir, "lib.so"), withSegments(many, Array(30_000).fill([4, 0, 0, 0, 0])));
    const from = performance.now();
    assert.equal((await run("read.symbol", { name: "first" })).symbols[0].offset, null, "no storage is listed");
    assert.ok(performance.now() - from < 5000 * SLOW, `${performance.now() - from} ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[+rea.tool/inspect_byte_entropy] whole-file, per-block and per-section entropy equal Python's on every fixture", async () => {
  let n = 0;
  for (const [file, key] of Object.entries(ENTROPY)) {
    const all: number[] = [];
    let offset: number | null = 0;
    let d!: { size: number; entropy: number; sections: { entropy: number }[] };
    while (offset !== null) {
      const r = await runOperation("read.entropy", { path: file, offset, limit: 1000 }, ctx);
      d = r.data as typeof d & { items: { entropy: number }[]; page: { next: number | null } };
      all.push(...(r.data as { items: { entropy: number }[] }).items.map((b) => b.entropy));
      offset = (r.data as { page: { next: number | null } }).page.next;
    }
    assert.equal(d.size, key.size, file);
    assert.ok(Math.abs(d.entropy - key.entropy) < 1e-6, `${file}: ${d.entropy} vs ${key.entropy}`);
    assert.equal(all.length, key.blocks.length, `${file}: blocks`);
    for (const [i, h] of all.entries()) assert.ok(Math.abs(h - key.blocks[i]!) < 1e-6, `${file} block ${i}`);
    const want = key.sections.flat().map(([, h]) => h);
    assert.equal(d.sections.length, want.length, `${file}: sections`);
    for (const [i, s] of d.sections.entries()) assert.ok(Math.abs(s.entropy - want[i]!) < 1e-6, `${file} section ${i}`);
    n += all.length + want.length;
  }
  assert.ok(n > 300, `${n} values compared`);
});

test("[-rea.tool/inspect_byte_entropy] an empty file has entropy 0 and no blocks; a block size out of range is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-entropy-"));
  try {
    writeFileSync(join(dir, "empty"), "");
    writeFileSync(join(dir, "same"), Buffer.alloc(10_000, 0x41));
    const e = (await runOperation("read.entropy", { path: "empty" }, { workspace: dir })).data as {
      entropy: number;
      page: { total: number };
    };
    assert.equal(e.entropy, 0);
    assert.equal(e.page.total, 0);
    const s = (await runOperation("read.entropy", { path: "same" }, { workspace: dir })).data as { entropy: number };
    assert.equal(s.entropy, 0, "one repeated byte carries no information");
    for (const block of [255, (1 << 20) + 1])
      await assert.rejects(runOperation("read.entropy", { path: "same", block }, { workspace: dir }), refused);
    const rnd = Buffer.alloc(1 << 16);
    for (let i = 0; i < rnd.length; i++) rnd[i] = (i * 2654435761) >>> 24;
    writeFileSync(join(dir, "mixed"), rnd);
    const m = (await runOperation("read.entropy", { path: "mixed" }, { workspace: dir })).data as {
      entropy: number;
    };
    assert.ok(m.entropy > 7.9 && m.entropy <= 8, `${m.entropy}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
