// Facts about Mach-O files: where a program starts that has a thread command, header flags, file
// types, commands and platforms by name, weak symbols, common symbols, and the debugger entries of a
// symbol table. The files are built field by field (scripts/macho-synth.ts) or compiled
// (fixtures/extra/facts-*); the expected answers are LLVM's, readelf's and those of Apple's loader.h
// (bench/oracle/machofacts.json, scripts/oracle-machofacts.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseMachO } from "@re4exa/core/probes/builtin/macho";
import {
  ARM,
  ARM64,
  base,
  buildMacho,
  command,
  main,
  SYNTH_MACHO,
  type SynthMacho,
  state,
  thread,
  words,
  X86,
  X86_64,
} from "../scripts/macho-synth.ts";
import { runOperation } from "../src/ops/registry.ts";
import { closePm } from "../src/pm/db.ts";
import { SLOW } from "./slow.ts";

interface KeySymbol {
  name: string;
  where: string;
  value: string | null;
  bind: string;
  /** The name an indirect symbol stands for. */
  for?: string;
}
interface KeyFile {
  sha256: string;
  /** The flags llvm-objdump has a name for. */
  flags: string[];
  flavors?: string[];
  pc?: string;
  entryoff?: number;
  symbols?: KeySymbol[];
  stabs?: number;
}
const EXTRA = join(import.meta.dirname, "..", "fixtures", "extra");
const KEY = JSON.parse(readFileSync(join(import.meta.dirname, "..", "bench", "oracle", "machofacts.json"), "utf8")) as {
  names: Record<"flags" | "filetypes" | "commands" | "platforms", Record<string, string>>;
  files: Record<string, KeyFile>;
  macho: Record<string, { symbols: KeySymbol[] }>;
  elf: Record<string, { name: string; value: string; size: number; type: string; bind: string; section: string }[]>;
};
const MACHO = "facts-aarch64-macos.o";
const ELF = "facts-x86_64-linux-gnu.o";

let ws: string;
before(() => {
  ws = mkdtempSync(join(tmpdir(), "reax-machofacts-"));
  for (const [name, spec] of Object.entries(SYNTH_MACHO)) writeFileSync(join(ws, name), buildMacho(spec));
  for (const f of [MACHO, ELF]) writeFileSync(join(ws, f), readFileSync(join(EXTRA, f)));
});
after(() => rmSync(ws, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: a result read in many shapes
type Any = any;
const ask = async (op: string, args: Record<string, unknown>): Promise<Any> =>
  runOperation(op, args, { workspace: ws });
let made = 0;
/** Writes a file built from its description and gives its name. */
function put(spec: SynthMacho | Buffer): string {
  const name = `made-${made++}`;
  writeFileSync(join(ws, name), Buffer.isBuffer(spec) ? spec : buildMacho(spec));
  return name;
}
const symbolsOf = async (path: string) => {
  const r = await ask("inventory.symbols", { path, limit: 200 });
  assert.equal(r.data.page.next, null, "one page holds them all");
  return { rows: r.data.items as Any[], notes: r.limitations as string[], coverage: r.coverage, text: r.text };
};
/** The entry that inventory.segments and inventory.overview show, and what they say about it. */
async function entryOf(path: string) {
  const segments = await ask("inventory.segments", { path });
  const overview = await ask("inventory.overview", { path });
  const symbols = await ask("inventory.symbols", { path });
  const entry = segments.data.slices[0].entry as string | null;
  assert.equal(overview.data.slices[0].entry, entry, "the overview shows the same entry");
  const about = (r: Any) =>
    (r.limitations as string[]).filter((x) => /LC_(MAIN|UNIXTHREAD)|entry point|flavor/.test(x));
  assert.deepEqual(about(symbols), [], "a result that shows no entry says nothing of it");
  assert.equal(about(segments).length, about(overview).length);
  return { entry, notes: about(segments), segments, overview };
}

/** What reax gives as the section of a symbol that is in none. */
const PLACES: Record<string, string | null> = { undefined: null, indirect: null, common: "*COM*", absolute: "*ABS*" };
/** What reax has to say of a symbol by the rule: undefined, common and indirect symbols have no address; a
 * common one is in the section *COM* and as large as its value says. */
const expected = (x: KeySymbol) => ({
  name: x.name,
  addr: ["undefined", "common", "indirect"].includes(x.where) ? null : x.value,
  bind: x.bind.startsWith("non-external") ? "local" : x.bind.startsWith("weak") ? "weak" : "global",
  defined: x.where !== "undefined",
  section: x.where in PLACES ? PLACES[x.where] : x.where,
  size: x.where === "common" ? Number(x.value) : null,
});
const shown = (x: Any) => ({
  name: x.name,
  addr: x.addr,
  bind: x.bind,
  defined: x.defined,
  section: x.section,
  size: x.section === "*COM*" ? x.size : null,
});
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

test("[+RX-1/macho-honest] the entry of a program without LC_MAIN is its thread command's program counter", async () => {
  for (const [name, spec] of Object.entries(SYNTH_MACHO)) {
    const key = KEY.files[name]!;
    const sha = createHash("sha256").update(buildMacho(spec)).digest("hex");
    assert.equal(sha, key.sha256, `${name}: the key is for these bytes`);
    const main = key.entryoff === undefined ? undefined : `0x${(base(spec.cpu) + BigInt(key.entryoff)).toString(16)}`;
    const { entry, notes } = await entryOf(name);
    assert.equal(entry, main ?? key.pc ?? null, name);
    assert.deepEqual(notes, [], name);
    const macho = await ask("inventory.macho", { path: name });
    const fields = macho.data.slices[0].loadCommands.find((x: Any) => x.cmd === "LC_UNIXTHREAD")?.fields;
    // reax names the states that have a program counter and gives another's number
    const flavors = key.flavors?.map((x) => (x === "x86_EXCEPTION_STATE64" ? "6" : x)).join(",");
    assert.deepEqual([fields?.flavor, fields?.pc], [flavors, key.pc], name);
    assert.equal(macho.coverage, "complete", name);
  }
});

test("[+RX-1/macho-honest] flags, file types, commands and platforms have the names of loader.h, and a number otherwise", async () => {
  const { flags, filetypes, commands, platforms } = KEY.names;
  const slice = async (spec: SynthMacho) => (await ask("inventory.macho", { path: put(spec) })).data.slices[0] as Any;
  const all = (await ask("inventory.macho", { path: "every-flag" })).data.slices[0].header.flags as string[];
  assert.deepEqual(all, [...Object.values(flags), "0x60000000"]);
  for (const name of KEY.files["every-flag"]!.flags) assert.ok(all.includes(name), `llvm-objdump names ${name}`);
  for (const [bit, name] of Object.entries(flags))
    assert.deepEqual((await slice({ cpu: ARM64, filetype: 1, flags: Number(bit) })).header.flags, [name]);
  const plain = (s: string | null) => String(s).toLowerCase().replaceAll(/[-_]/g, ""); // core's names have dashes
  for (const [value, name] of Object.entries(filetypes))
    assert.equal(
      plain(parseMachO(buildMacho({ cpu: ARM64, filetype: Number(value) })).slices[0]!.filetype),
      plain(name),
    );
  const types = { ...filetypes, 0: "0x0", 15: "0xf", 4096: "0x1000" };
  for (const [value, name] of Object.entries(types))
    assert.equal((await slice({ cpu: ARM64, filetype: Number(value) })).header.filetype, name);
  // 48 zero bytes are enough for the fields of any command, and leave them all empty
  for (const [value, name] of Object.entries({ ...commands, 58: null, 2147483706: null })) {
    const got = await slice({ cpu: ARM64, commands: [command(Number(value), Buffer.alloc(48))] });
    assert.equal(got.loadCommands[1].cmd, name ? `LC_${name}` : `0x${Number(value).toString(16)}`);
  }
  for (const [value, name] of Object.entries({ ...platforms, 25: "platform 25" })) {
    const spec = { cpu: ARM64, commands: [command(0x32, words(Number(value), 0xc0000, 0xc0000, 0))] };
    assert.equal((await slice(spec)).loadCommands[1].fields.platform, name.toLowerCase());
    if (value in platforms) assert.equal(plain(parseMachO(buildMacho(spec)).slices[0]!.platform), plain(name));
  }
});

test("[+RX-1/macho-honest] flags of a code signature that have no name are given as one number", async () => {
  const b = readFileSync(join(EXTRA, "..", "bin", "hello-aarch64-macos-s"));
  const flags = b.indexOf(Buffer.from("fade0c02", "hex")) + 12; // of the CodeDirectory, by its magic
  assert.equal(b.readUInt32BE(flags), 0x20002);
  const read = async () =>
    (await ask("inventory.macho", { path: put(b) })).data.slices[0].signature.codeDirectories[0].flags;
  assert.deepEqual(await read(), ["adhoc", "linker-signed"]);
  b.writeUInt32BE(0x44020002, flags);
  assert.deepEqual(await read(), ["adhoc", "linker-signed", "0x44000000"]);
});

test("[+RX-1/macho-honest] of a file signed with a certificate it is said that only the hashes were checked", async () => {
  const b = readFileSync(join(EXTRA, "..", "bin", "hello-aarch64-macos-s"));
  const at = b.indexOf(Buffer.from("fade0cc0", "hex"));
  const cd = b.indexOf(Buffer.from("fade0c02", "hex"));
  const directory = b.subarray(cd, cd + b.readUInt32BE(cd + 4));
  // the same code directory, and a blob of type 0x10000 beside it, which holds the certificates: empty when ad hoc
  const signed = (cms: Buffer) => {
    const head = Buffer.alloc(28);
    const length = 28 + directory.length + 8 + cms.length;
    [0xfade0cc0, length, 2, 0, 28, 0x10000, 28 + directory.length].forEach((v, i) => {
      head.writeUInt32BE(v, i * 4);
    });
    const blob = Buffer.alloc(8);
    blob.writeUInt32BE(0xfade0b01, 0);
    blob.writeUInt32BE(8 + cms.length, 4);
    return Buffer.concat([b.subarray(0, at), head, directory, blob, cms]);
  };
  const read = async (x: Buffer) => {
    const r = await ask("inventory.macho", { path: put(x) });
    const about = r.limitations.filter((l: string) => /certificate/.test(l));
    return [r.data.slices[0].signature.cms, about, r.coverage, /signed with a certificate/.test(r.text)];
  };
  const said = "the certificate was not checked, nor that it signed this file: only the hashes were";
  // what is said of the certificate is a fact about the file, and nothing in it that was not read
  assert.deepEqual(await read(signed(Buffer.alloc(40, 1))), [true, [said], "complete", true]);
  assert.deepEqual(await read(signed(Buffer.alloc(0))), [false, [], "complete", false]);
});

test("[+RX-1/macho-honest] a thread-local variable has the kind object, and a filter by the kind tls says so", async () => {
  // beside the program's code a segment with one section, of the type S_THREAD_LOCAL_VARIABLES, and a variable in it
  const name = (s: string) => Buffer.from(s.padEnd(16, "\0"));
  const longs = (...values: bigint[]) => Buffer.from(new BigUint64Array(values).buffer);
  const at = base(ARM64) + 0x1000n;
  const segment = [name("__DATA"), longs(at, 0x1000n, 0n, 0n), words(3, 3, 1, 0)];
  const section = [name("__thread_vars"), name("__DATA"), longs(at, 24n), words(0, 3, 0, 0, 0x13, 0, 0, 0)];
  const symbols = [
    { name: "_main", type: 0x0f, sect: 1, value: base(ARM64) + 0xf00n },
    { name: "_counter", type: 0x0f, sect: 2, value: at },
  ];
  const path = put({ cpu: ARM64, commands: [command(0x19, ...segment, ...section)], symbols });
  const listed = async (kind: string) => {
    const r = await ask("inventory.symbols", { path, kind });
    const rows = r.data.items.map((x: Any) => `${x.name} ${x.section}`);
    return [rows, r.coverage, r.limitations.filter((x: string) => /thread-local/.test(x))];
  };
  const said =
    "the thread-local variables that a Mach-O file names are listed as kind=object, in section __thread_vars";
  assert.deepEqual(await listed("object"), [["_counter __DATA,__thread_vars"], "complete", []]);
  assert.deepEqual(await listed("tls"), [[], "complete", [said]]);
  // a universal file too; an ELF file says of a symbol itself that it is thread-local
  const universal = join(import.meta.dirname, "..", "fixtures", "bin", "hello-universal-macos-s");
  const both = await ask("inventory.symbols", { path: put(readFileSync(universal)), kind: "tls" });
  assert.equal(both.limitations.filter((x: string) => x === said).length, 1);
  const elf = await ask("inventory.symbols", { path: ELF, kind: "tls" });
  assert.ok(!elf.limitations.some((x: string) => /thread-local/.test(x)));
});

test("[+RX-1/macho-honest] symbols are weak as llvm-nm says, and a common one has a size and no address, as in ELF", async () => {
  for (const name of ["symbol-kinds", "symbols-and-stabs", "only-commons", "indirect-symbols"]) {
    const { rows, coverage } = await symbolsOf(name);
    assert.deepEqual(rows.map(shown).sort(byName), KEY.files[name]!.symbols!.map(expected).sort(byName), name);
    assert.equal(coverage, "complete", name);
  }
  const object = await symbolsOf(MACHO);
  assert.deepEqual(object.rows.map(shown).sort(byName), KEY.macho[MACHO]!.symbols.map(expected).sort(byName));

  // the ELF object file of the same source: as readelf says, and as the Mach-O file does
  const elf = await symbolsOf(ELF);
  const key = KEY.elf[ELF]!.filter((x) => x.name.startsWith("reax_"));
  assert.equal(key.length, 8);
  for (const x of key) {
    const mine = elf.rows.find((r) => r.name === x.name);
    const other = object.rows.find((r) => r.name === `_${x.name}`);
    const common = x.section === "COM";
    assert.deepEqual([mine.defined, mine.bind], [x.section !== "UND", x.bind.toLowerCase()], x.name);
    assert.equal(mine.addr, common || x.section === "UND" ? null : x.value, x.name);
    if (common) assert.deepEqual([mine.section, mine.size, mine.kind], ["*COM*", x.size, "object"], x.name);
    const same = common ? ["bind", "defined", "addr", "size", "kind", "section"] : ["bind", "defined"];
    for (const field of same) assert.equal(other[field], mine[field], `${x.name}: ${field}`);
  }
  for (const [path, name] of [
    [MACHO, "_reax_shared"],
    [ELF, "reax_shared"],
  ] as const) {
    const one = await ask("read.symbol", { path, name });
    assert.equal(one.data.symbols[0].offset, null);
    assert.ok(one.text.includes("common, not placed before linking  object global, 4096 bytes, in *COM*"), one.text);
    assert.ok((await symbolsOf(path)).text.includes(`\n  common  object global  ${name}  (*COM*)`));
  }
  const home = mkdtempSync(join(tmpdir(), "reax-machofacts-home-"));
  try {
    await runOperation("session.index", { path: MACHO }, { workspace: ws, home });
    const found = await runOperation("search.symbols", { path: MACHO, query: "_reax_sh" }, { workspace: ws, home });
    assert.match(found.text, /\n {2}common {2}object global {2}_reax_shared {2}\[/);
  } finally {
    closePm(home);
    rmSync(home, { recursive: true, force: true });
  }
});

test("[+RX-1/macho-honest] a common symbol is defined and not an import, and a note counts the debugger entries", async () => {
  for (const [path, symbols] of [
    [MACHO, KEY.macho[MACHO]!.symbols],
    ["symbol-kinds", KEY.files["symbol-kinds"]!.symbols!],
    ["only-commons", KEY.files["only-commons"]!.symbols!],
  ] as const) {
    const native = await ask("inventory.native", { path });
    const imports = symbols.filter((x) => x.where === "undefined").map((x) => x.name);
    assert.deepEqual([...native.data.slices[0].imports.names].sort(), imports.sort(), path);
    const defined = symbols.filter((x) => x.where !== "undefined" && /^(weak )?external/.test(x.bind)).length;
    const says = `${defined} external symbols are defined`;
    assert.ok(
      native.limitations.some((x: string) => x.includes(says)),
      `${path}: ${says}: ${native.limitations}`,
    );
  }
  for (const name of ["symbols-and-stabs", "only-stabs"]) {
    const { rows, notes, coverage } = await symbolsOf(name);
    assert.equal(rows.length, KEY.files[name]!.symbols!.length);
    const says = `${KEY.files[name]!.stabs} debugger entries (stabs) of the symbol table are not listed`;
    assert.ok(notes.includes(says), `${name}: ${notes}`);
    assert.equal(coverage, "complete", name);
  }
  assert.ok(!(await symbolsOf("symbol-kinds")).notes.some((x) => x.includes("stabs")));
});

test("[+RX-1/macho-honest] an indirect symbol is defined and has no address: its value is where the name it stands for is", async () => {
  const path = "indirect-symbols";
  const mine = KEY.files[path]!.symbols![1]!;
  assert.deepEqual([mine.name, mine.where, mine.value, mine.for], ["_my_alloc", "indirect", null, "_malloc"]);
  assert.equal(SYNTH_MACHO[path]!.symbols![1]!.value, 1n, "where the string table has _malloc");
  const { rows, text } = await symbolsOf(path);
  const row = rows.find((x) => x.name === mine.name);
  assert.deepEqual([row.addr, row.section, row.size, row.defined, row.library], [null, null, null, true, null]);
  assert.ok(text.includes("\n  indirect  other global  _my_alloc"), text);
  assert.ok(text.includes("\n  undefined  other global  _malloc"), text);
  const one = await ask("read.symbol", { path, name: mine.name });
  assert.deepEqual([one.data.found, one.data.symbols[0].addr, one.data.symbols[0].offset], [true, null, null]);
  assert.ok(one.text.includes("\n  indirect, another name for a symbol  other global  [nlist]"), one.text);
  assert.equal((await ask("read.symbol", { path, address: "0x1" })).data.symbol, null, "it is not at its value");
  const native = await ask("inventory.native", { path });
  assert.deepEqual(native.data.slices[0].imports.names, ["_malloc"]);
  assert.deepEqual((await ask("inventory.overview", { path })).data.slices[0].symbols, { defined: 2, undefined: 1 });
  const home = mkdtempSync(join(tmpdir(), "reax-machofacts-home-"));
  try {
    await runOperation("session.index", { path }, { workspace: ws, home });
    const found = await runOperation("search.symbols", { path, query: "_my_alloc" }, { workspace: ws, home });
    assert.match(found.text, /\n {2}indirect {2}other global {2}_my_alloc {2}\[/);
  } finally {
    closePm(home);
    rmSync(home, { recursive: true, force: true });
  }
});

test("[-RX-1/macho-honest] an indirect symbol whose value is the place of no name has no address either, in both word sizes", async () => {
  for (const [cpu, value] of [
    [ARM64, 0xffffffffffffffffn],
    [ARM64, 0n],
    [ARM, 0xffffffffn],
  ] as const) {
    const symbols = [{ name: "_alias", type: 0xb, sect: 1, value }];
    const { rows, coverage } = await symbolsOf(put({ cpu, filetype: 1, symbols }));
    assert.deepEqual(
      rows.map((x) => [x.name, x.addr, x.section, x.defined]),
      [["_alias", null, null, true]],
    );
    assert.equal(coverage, "complete");
  }
});

test("[-RX-1/macho-honest] a thread command that is cut, empty or of an unknown flavor gives no entry and says why", async () => {
  const whole = state(X86_64, 4, 21, 8);
  const cases: [string, SynthMacho][] = [
    ["cut in its state", { cpu: X86_64, commands: [thread(whole.subarray(0, 100))] }],
    ["a count of 0xffffffff", { cpu: X86_64, commands: [thread(state(X86_64, 4, 21, 8, 0xffffffff))] }],
    ["a count one word short of the program counter", { cpu: X86_64, commands: [thread(state(X86_64, 4, 21, 8, 33))] }],
    ["8 bytes", { cpu: X86_64, commands: [thread()] }],
    ["a flavor without a count", { cpu: X86_64, commands: [thread(words(4))] }],
    ["an unknown flavor", { cpu: X86_64, commands: [thread(state(X86_64, 99, 21, 8))] }],
    ["the flavor of another processor", { cpu: ARM64, commands: [thread(state(ARM64, 4, 34, 8))] }],
    ["a processor reax has no rule for", { cpu: 18, commands: [thread(state(18, 1, 40, 4))] }],
  ];
  for (const [what, spec] of cases) {
    const path = put(spec);
    const { entry, notes, segments, overview } = await entryOf(path);
    assert.equal(entry, null, what);
    assert.equal(notes.length, 1, `${what}: ${notes}`);
    assert.match(notes[0]!, /the entry point is not known: /, what);
    assert.deepEqual([segments.coverage, overview.coverage], ["partial", "partial"], what);
    const macho = await ask("inventory.macho", { path });
    assert.deepEqual([macho.coverage, macho.limitations.length], ["partial", 1], what);
    assert.equal(macho.data.slices[0].loadCommands[1].fields.pc, undefined, what);
  }
  // a state that ends right after the program counter is enough, one register less is not
  for (const [cpu, flavor, registers, bytes] of [
    [X86_64, 4, 17, 8],
    [X86, 1, 11, 4],
    [ARM64, 6, 33, 8],
    [ARM, 1, 16, 4],
  ] as const) {
    const enough = await entryOf(put({ cpu, commands: [thread(state(cpu, flavor, registers, bytes))] }));
    assert.equal(enough.entry, `0x${(base(cpu) + BigInt(16 * registers)).toString(16)}`);
    const short = await entryOf(put({ cpu, commands: [thread(state(cpu, flavor, registers - 1, bytes))] }));
    assert.deepEqual([enough.notes.length, short.entry, short.notes.length], [0, null, 1]);
  }
});

test("[+RX-1/macho-honest] in a universal binary each slice has its own entry, and a note names its slice", async () => {
  const cut = buildMacho({ cpu: X86, commands: [thread(state(X86, 1, 10, 4))] });
  const slices = [buildMacho(SYNTH_MACHO["thread-x86_64"]!), buildMacho(SYNTH_MACHO["thread-arm64"]!), cut];
  const cpus = [X86_64, ARM64, X86];
  const header = Buffer.alloc(0x4000);
  // fat_header and fat_arch are big-endian: the CPU, its subtype, the slice's offset, size and alignment
  const fields = slices.flatMap((x, i) => [cpus[i]!, 3, 0x4000 * (i + 1), x.length, 14]);
  [0xcafebabe, slices.length, ...fields].forEach((v, i) => {
    header.writeUInt32BE(v, i * 4);
  });
  const parts = slices.map((x) => Buffer.concat([x, Buffer.alloc(0x4000 - x.length)]));
  const r = await ask("inventory.segments", { path: put(Buffer.concat([header, ...parts])) });
  assert.deepEqual(
    r.data.slices.map((x: Any) => x.entry),
    [KEY.files["thread-x86_64"]!.pc, KEY.files["thread-arm64"]!.pc, null],
  );
  assert.equal(r.limitations.length, 1, r.limitations.join());
  assert.match(r.limitations[0], /^x86: the entry point is not known: LC_UNIXTHREAD has only 10 words/);
});

test("[-RX-1/macho-honest] of two thread commands the first is read, and LC_MAIN goes before a thread", async () => {
  const first = thread(state(X86_64, 4, 21, 8));
  const second = thread(state(X86_64, 4, 21, 8).fill(0x11, 8));
  const two = await entryOf(put({ cpu: X86_64, commands: [first, second] }));
  assert.equal(two.entry, KEY.files["thread-x86_64"]!.pc);
  assert.match(two.notes.join(), /2 LC_UNIXTHREAD commands, of which the first was read/);
  assert.equal(two.segments.coverage, "partial");
  const unknown = thread(state(X86_64, 99, 21, 8));
  for (const commands of [
    [main(0xf40n), first],
    [first, main(0xf40n)],
    [unknown, main(0xf40n)],
  ]) {
    const both = await entryOf(put({ cpu: X86_64, commands }));
    assert.deepEqual([both.entry, both.notes], ["0x100000f40", []]);
  }
  // an LC_MAIN whose offset no segment holds, and one that ends in its offset
  for (const bad of [main(0x7000000n), command(0x80000028, words(0xf40))]) {
    const lost = await entryOf(put({ cpu: X86_64, commands: [bad] }));
    assert.deepEqual([lost.entry, lost.notes.length, lost.segments.coverage], [null, 1, "partial"]);
  }
});

test("[-RX-1/macho-honest] a common symbol of 2^53 bytes or more is listed without a size, and the result is partial", async () => {
  const symbols = [
    { name: "_huge", type: 1, value: 0xffffffffffffffffn },
    { name: "_larger", type: 1, value: 1n << 53n },
    { name: "_largest", type: 1, value: (1n << 53n) - 1n },
  ];
  const path = put({ cpu: ARM64, filetype: 1, symbols });
  const { rows, notes, coverage } = await symbolsOf(path);
  assert.deepEqual(rows.map((x) => [x.name, x.addr, x.size, x.section]).sort(), [
    ["_huge", null, null, "*COM*"],
    ["_larger", null, null, "*COM*"],
    ["_largest", null, 9007199254740991, "*COM*"],
  ]);
  assert.equal(coverage, "partial");
  assert.ok(
    notes.some((x) => x.startsWith("2 common symbols have a size of 2^53 bytes or more")),
    notes.join(),
  );
  const native = await ask("inventory.native", { path });
  assert.deepEqual(native.data.slices[0].imports.names, []);
});

test("[-RX-1/macho-honest] 16 MB of thread states and of symbols are read in bounded time and output", async () => {
  const states = Buffer.alloc(16 << 20);
  for (let i = 0; i < states.length; i += 8) states.writeUInt32LE(99, i); // flavor 99 with no words, again and again
  const threads = put({ cpu: X86_64, commands: [thread(states)] });
  const count = 1 << 20;
  const table = Buffer.alloc(count * 16);
  for (let i = 0; i < count; i++) {
    table.writeUInt8(i % 2 ? 0x24 : 1, i * 16 + 4); // a debugger entry, a common symbol, in turn
    table.writeUInt32LE(8, i * 16 + 8);
  }
  const small = buildMacho({ cpu: X86_64, filetype: 1, symbols: [{ name: "_a", type: 1 }] });
  const symtab = small.indexOf(words(2, 24));
  small.writeUInt32LE(small.length, symtab + 8);
  small.writeUInt32LE(count, symtab + 12);
  const many = put(Buffer.concat([small, table]));
  const start = process.cpuUsage();
  const { entry, notes } = await entryOf(threads);
  assert.deepEqual([entry, notes.length], [null, 1]);
  const macho = await ask("inventory.macho", { path: threads });
  assert.equal(macho.coverage, "partial");
  assert.ok(JSON.stringify(macho).length < 20_000);
  const list = await ask("inventory.symbols", { path: many, limit: 1 });
  assert.match(list.limitations.join(), /\d+ debugger entries \(stabs\)/);
  const used = process.cpuUsage(start);
  assert.ok((used.user + used.system) / 1e6 < 20 * SLOW, `${(used.user + used.system) / 1e6} s of processor time`);
});

test("[-RX-1/coverage-overview] a Mach-O file that ends inside its string table is partial, for a name in it may be cut short: a thin file at its own end, a universal one at the slice's, whatever follows it; with the whole table, or no symbol to name, nothing is said", async () => {
  const symbols = [
    { name: "_main", type: 0xf, sect: 1, value: base(ARM64) + 0xf00n },
    { name: "_printf", type: 1 },
  ];
  const whole = buildMacho({ cpu: ARM64, symbols });
  const cut = (b: Buffer, n: number) => b.subarray(0, b.length - n);
  /** A copy whose LC_SYMTAB has another string table: its offset and size. */
  const strings = (offset: number, size: number) => {
    const b = Buffer.from(whole);
    b.writeUInt32LE(offset, b.indexOf(words(2, 24)) + 16);
    b.writeUInt32LE(size, b.indexOf(words(2, 24)) + 20);
    return b;
  };
  const at = whole.length - "\0_main\0_printf\0".length;
  const past = (what: string) => `the string table runs past the end of the ${what}: a name in it may be cut short`;
  const outside = (n: number) => `${n} names of the symbol table lie outside its string table or the file`;
  const answer = (r: Any) => [
    r.data.items.map((x: Any) => x.name),
    r.coverage,
    r.limitations.filter((x: string) => x.includes("string table")),
  ];
  for (const [what, b, names, said] of [
    ["whole", whole, ["_main", "_printf"], []],
    ["more bytes after it", Buffer.concat([whole, Buffer.alloc(9, "x")]), ["_main", "_printf"], []],
    ["without the last NUL", cut(whole, 1), ["_main", "_printf"], [past("file")]],
    ["without 3 bytes", cut(whole, 3), ["_main", "_prin"], [past("file")]],
    ["without the last name", cut(whole, 8), ["_main", ""], [outside(1), past("file")]],
    ["a table of size 0", strings(at, 0), ["", ""], [outside(2)]],
    ["a table of size 0 past the end", strings(whole.length + 9, 0), ["", ""], [outside(2)]],
    ["only debugger entries", cut(buildMacho(SYNTH_MACHO["only-stabs"]!), 1), [], []],
    ["no symbol table", buildMacho({ cpu: ARM64 }), [], []],
  ] as const) {
    const r = await ask("inventory.symbols", { path: put(b) });
    assert.deepEqual(answer(r), [names, said.length ? "partial" : "complete", said], what);
  }

  // the second slice starts where the first ends, 3 bytes before its string table does
  const first = cut(buildMacho({ cpu: X86_64, symbols }), 3);
  const header = Buffer.alloc(48);
  const parts = [X86_64, 3, 48, first.length, 0, ARM64, 0, 48 + first.length, whole.length, 0];
  [0xcafebabe, 2, ...parts].forEach((v, i) => {
    header.writeUInt32BE(v, i * 4);
  });
  const path = put(Buffer.concat([header, first, whole]));
  const slice = async (arch: string) => answer(await ask("inventory.symbols", { path, arch }));
  assert.deepEqual(await slice("x86_64"), [["_main", "_prin"], "partial", [past("slice")]]);
  assert.deepEqual(await slice("arm64"), [["_main", "_printf"], "complete", []]);
  const all = await ask("inventory.overview", { path });
  assert.deepEqual(
    all.limitations.filter((x: string) => x.includes("string table")),
    [`x86_64: ${past("slice")}`],
  );
});
