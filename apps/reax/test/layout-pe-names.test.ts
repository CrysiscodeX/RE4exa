// Section names longer than 8 bytes in a PE file: the section table has an offset into the COFF string table, near the
// end of the file. A name that is not read there is counted in a limitation. The files are built here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import type { LayoutSlice } from "../src/readers/layout.ts";
import { SLOW } from "./slow.ts";

const HEAD = 64 + 24 + 240;

/** An x86_64 image with one section for each of `names`, which are written to the section table as they are; then one
 * symbol, and `strings` where the string table is. */
function pe(names: string[], strings: Buffer, pointer = true): Buffer {
  const symbols = HEAD + names.length * 40;
  const b = Buffer.alloc(symbols + 18);
  b.write("MZ");
  b.writeUInt32LE(64, 0x3c);
  b.write("PE", 64);
  b.writeUInt16LE(0x8664, 68);
  b.writeUInt16LE(names.length, 70);
  if (pointer) b.writeUInt32LE(symbols, 76);
  if (pointer) b.writeUInt32LE(1, 80);
  b.writeUInt16LE(240, 84);
  b.writeUInt16LE(0x22, 86);
  b.writeUInt16LE(0x20b, 88);
  b.writeBigUInt64LE(0x140000000n, 112);
  b.writeUInt32LE(16, 196);
  for (const [i, name] of names.entries()) {
    const o = HEAD + i * 40;
    b.write(name, o, 8, "latin1");
    b.writeUInt32LE(16, o + 8);
    b.writeUInt32LE(4096 * (i + 1), o + 12);
    b.writeUInt32LE(0x42000040, o + 36);
  }
  return Buffer.concat([b, strings]);
}

/** A string table: its size, the four bytes of the size included, and then `text`. */
function table(text: string, size = text.length + 4): Buffer {
  const t = Buffer.alloc(4 + text.length);
  t.writeUInt32LE(size);
  t.write(text, 4, "latin1");
  return t;
}

/** inventory.segments on `file`: the section names, what it says about them, and the processor time in ms. */
async function read(file: Buffer) {
  const workspace = mkdtempSync(join(tmpdir(), "reax-pe-names-"));
  try {
    writeFileSync(join(workspace, "a.exe"), file);
    const start = process.cpuUsage();
    const r = await runOperation("inventory.segments", { path: "a.exe" }, { workspace });
    const { user, system } = process.cpuUsage(start);
    const { sections } = (r.data as { slices: LayoutSlice[] }).slices[0]!;
    const { coverage, limitations } = r;
    return { names: sections.map((s) => s.name), coverage, limitations, ms: (user + system) / 1000, r };
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

// ".debug_aranges" is at 4, ".debug_info" at 19 and ".debug_frame" at 31
const TEXT = ".debug_aranges\0.debug_info\0.debug_frame\0";
const NAMES = [".text", "/4", "/19", "/31"];
const LONG = [".text", ".debug_aranges", ".debug_info", ".debug_frame"];
const note = (n: number, first: string) =>
  `x86_64: ${n} section names are not read from the COFF string table, which is missing, cut short or has no whole name at their offsets; they stay as the section table has them ("${first}")`;

test("[+rea.tool/list_segments] a PE section name longer than 8 bytes is read from the COFF string table, at a decimal or a base64 offset, with no limitation", async () => {
  const whole = await read(pe(NAMES, table(TEXT)));
  assert.deepStrictEqual([whole.names, whole.coverage, whole.limitations], [LONG, "complete", []]);
  // LLVM writes six digits: 19 is "T" and 10,000,000 is "mJaA", with an "A" for each zero before it
  const far = await read(pe(["//AAAAAT", "//AAmJaA"], table(`${TEXT.padEnd(9_999_996, "x")}.debug_line\0`)));
  assert.deepStrictEqual([far.names, far.coverage, far.limitations], [[".debug_info", ".debug_line"], "complete", []]);
  // the size runs past the end of the file, which still has every section name whole
  const cut = await read(pe(NAMES, table(TEXT, 5_000)));
  assert.deepStrictEqual([cut.names, cut.coverage, cut.limitations], [LONG, "complete", []]);
});

test("[-rea.tool/list_segments] PE section names that are not whole in the COFF string table stay as the section table has them, and are counted in one limitation", async () => {
  const strings = table(TEXT);
  const cases: [string, Buffer, string[], number][] = [
    ["cut before the table", pe(NAMES, Buffer.alloc(0)), NAMES, 3],
    ["cut in the table's size", pe(NAMES, strings.subarray(0, 3)), NAMES, 3],
    ["cut in the first name", pe(NAMES, strings.subarray(0, 10)), NAMES, 3],
    ["cut before the second name's zero", pe(NAMES, strings.subarray(0, 30)), [".text", LONG[1]!, "/19", "/31"], 2],
    ["cut after the second name's zero", pe(NAMES, strings.subarray(0, 31)), [...LONG.slice(0, 3), "/31"], 1],
    ["the size ends before the third name", pe(NAMES, table(TEXT, 31)), [...LONG.slice(0, 3), "/31"], 1],
    ["the size ends in the second name", pe(NAMES, table(TEXT, 25)), [".text", LONG[1]!, "/19", "/31"], 2],
    ["the size is 0", pe(NAMES, table(TEXT, 0)), NAMES, 3],
    ["no pointer to the symbols", pe(NAMES, strings, false), NAMES, 3],
    ["offsets in the table's size", pe(["/0", "/3", "/4"], strings), ["/0", "/3", LONG[1]!], 2],
    ["a base64 offset past the end", pe(["//////9I", "/4"], strings), ["//////9I", LONG[1]!], 1],
  ];
  for (const [what, file, names, unread] of cases) {
    const got = await read(file);
    const first = names.find((n) => n.startsWith("/"))!;
    assert.deepStrictEqual([got.names, got.coverage, got.limitations], [names, "partial", [note(unread, first)]], what);
  }
  // names that only look like offsets are written out
  const plain = await read(pe(["/", "//", "/4a", "//AA AA", "a/4"], Buffer.alloc(0)));
  assert.deepStrictEqual([plain.names, plain.limitations], [["/", "//", "/4a", "//AA AA", "a/4"], []]);
});

test("[-rea.tool/list_segments] 5,000 PE section names in a string table without a zero, or cut off, are counted in one limitation, in linear time", async () => {
  const names = Array.from({ length: 5_000 }, (_, i) => `/${i + 4}`);
  const run = Buffer.alloc(32 * 1024 * 1024, "x");
  run.writeUInt32LE(run.length);
  for (const strings of [run, Buffer.alloc(0)]) {
    const got = await read(pe(names, strings));
    assert.deepStrictEqual(got.names, names);
    assert.deepStrictEqual([got.coverage, got.limitations], ["partial", [note(5_000, "/4")]]);
    assert.ok(JSON.stringify(got.r.data).length < 1024 * 1024);
    assert.ok(got.ms < 3_000 * SLOW, `${got.ms} ms of processor time`);
  }
});
