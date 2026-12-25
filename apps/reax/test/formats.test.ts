// inventory.notes and inventory.go against independent readers: llvm-readobj --notes and Go's own
// debug/buildinfo and debug/gosym (bench/oracle/notes.json and go.json, from scripts/oracle.ts),
// on the zig corpus and the extra fixtures (fixtures/extra, pinned by digest); GNU build attribute
// notes against GNU readelf, on files scripts/elf-notes-synth.ts makes.
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { buildNotesElf, FORMS, FUNC, nameField, OPEN, type RawNote, SYNTH_NOTES } from "../scripts/elf-notes-synth.ts";
import { checkExtra, EXTRA } from "../scripts/extra-fixtures.ts";
import { digestRows } from "../scripts/oracle.ts";
import type { BuildAttributeKey } from "../scripts/oracle-formats.ts";
import { runOperation } from "../src/ops/registry.ts";
import type { GoFunc } from "../src/readers/go.ts";
import type { Note } from "../src/readers/notes.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
// biome-ignore lint/suspicious/noExplicitAny: the keys are JSON from other tools
type Any = any;
const NOTES_JSON = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "notes.json"), "utf8"));
const NOTES = NOTES_JSON.files as Record<string, Any[]>;
const MADE = NOTES_JSON.made as Record<string, BuildAttributeKey[]>;
const GO = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "go.json"), "utf8")).files as Record<string, Any>;
const refused = (e: unknown) => isCoreError(e) && e.code === "bad_request";

test("[+RX-1/extra-fixtures] every extra fixture matches its manifest digest", () => {
  assert.deepStrictEqual(checkExtra(), []);
});

test("[-RX-1/extra-fixtures] a changed, an unlisted and a missing fixture are each reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-extra-"));
  try {
    cpSync(EXTRA, dir, { recursive: true });
    writeFileSync(join(dir, "c-notes-x86_64-linux-gnu"), "changed");
    writeFileSync(join(dir, "stray"), "x");
    rmSync(join(dir, "go-hello-x86_64-windows.exe"));
    const p = checkExtra(dir);
    assert.ok(
      p.some((x) => /c-notes.*digest/.test(x)),
      p.join("; "),
    );
    assert.ok(p.some((x) => /stray is not in the manifest/.test(x)));
    assert.ok(p.some((x) => /windows.exe is missing/.test(x)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** reax's note in llvm-readobj's shape: its section, owner, size, type name and decoded fields. */
function asKey(n: Note) {
  const fields: Record<string, string> = {};
  if (n.buildId) fields["Build ID"] = n.buildId;
  if (n.abi) {
    fields.OS = n.abi.os;
    fields.ABI = n.abi.version;
  }
  for (const p of n.properties ?? []) fields[p.type] = p.values.join(", ");
  return { section: n.in, owner: n.owner, dataSize: n.descSize, type: n.typeName, fields };
}

test("[+rea.tool/inspect_elf_notes] every ELF fixture's notes equal llvm-readobj's: build ID, ABI tag, x86 property note, Go build ID", async () => {
  let n = 0;
  for (const [key, want] of Object.entries(NOTES)) {
    const extra = key.startsWith("extra/");
    const path = extra ? key.slice(6) : key;
    const r = await runOperation("inventory.notes", { path }, { workspace: extra ? EXTRA : BIN });
    const got = (r.data as { notes: Note[] }).notes.map(asKey);
    // llvm-readobj names no Go note type and prints a raw dump; reax decodes it
    const expected = want.map((k: Any) => ({
      ...k,
      type: k.type === "Unknown" && k.owner === "Go" ? "NT_GO_BUILD_ID" : k.type,
      fields: k.owner === "Go" ? {} : k.fields,
    }));
    assert.deepStrictEqual(got, expected, key);
    n += got.length;
  }
  assert.ok(n >= 9, `${n} notes compared`);
  // the Go build ID note decodes to the same text Go's linker wrote
  const go = (await runOperation("inventory.notes", { path: "go-hello-x86_64-linux" }, { workspace: EXTRA })).data as {
    notes: Note[];
  };
  assert.match(go.notes.find((x) => x.owner === "Go")!.goBuildId!, /^[\w-]+\/[\w-]+\/[\w-]+\/[\w-]+$/);
});

test("[-rea.tool/inspect_elf_notes] a PE or Mach-O file is refused, and a cut note is not invented", async () => {
  for (const path of ["hello-x86_64-windows-gnu-s.exe", "hello-aarch64-macos-s"])
    await assert.rejects(runOperation("inventory.notes", { path }, { workspace: BIN }), refused, path);
  const dir = mkdtempSync(join(tmpdir(), "reax-notes-"));
  try {
    // cut the build ID's descriptor in half: that note is dropped, the ones before it stay
    const b = Buffer.from(readFileSync(join(EXTRA, "c-notes-x86_64-linux-gnu")));
    const at = b.indexOf(Buffer.from("GNU\0", "latin1"), b.indexOf(Buffer.from([0x14, 0, 0, 0, 3, 0, 0, 0])));
    b.writeUInt32LE(0x7fffffff, at - 8); // an impossible descriptor size
    writeFileSync(join(dir, "cut"), b);
    const r = (await runOperation("inventory.notes", { path: "cut" }, { workspace: dir })).data as { notes: Note[] };
    assert.ok(!r.notes.some((x) => x.buildId), "no build ID is reported from a broken note");
    assert.ok(
      r.notes.some((x) => x.properties),
      "the property note before it is still read",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** inventory.notes on each file given, by its name. */
async function notesOf(files: Record<string, Buffer>) {
  const dir = mkdtempSync(join(tmpdir(), "reax-notes-"));
  try {
    const out: Record<string, { notes: Note[]; text: string[]; coverage: string; limitations: string[] }> = {};
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(dir, name), bytes);
      const r = await runOperation("inventory.notes", { path: name }, { workspace: dir });
      out[name] = { ...r, notes: (r.data as { notes: Note[] }).notes, text: r.text.split("\n").slice(1) };
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("[+rea.tool/inspect_elf_notes] GNU build attribute notes of every kind say what GNU readelf says of them, in 32-bit and 64-bit files of both byte orders", async () => {
  const got = await notesOf(Object.fromEntries(FORMS.map((f) => [f.name, buildNotesElf(f, SYNTH_NOTES)])));
  assert.deepStrictEqual(Object.keys(MADE), Object.keys(got));
  for (const [file, want] of Object.entries(MADE)) {
    const r = got[file]!;
    assert.deepStrictEqual(
      r.notes.map((x) => ({
        section: x.in,
        owner: x.owner,
        type: x.typeName,
        dataSize: x.descSize,
        attribute: x.attribute,
      })),
      want,
      file,
    );
    assert.deepStrictEqual([r.coverage, r.limitations], ["complete", []], file);
  }
  // the text, one section to a file: a result's text ends after 8,000 characters
  const alone = Object.entries(SYNTH_NOTES).map(([s, notes]) => [`x${s}`, buildNotesElf(FORMS[0]!, { [s]: notes })]);
  for (const [file, r] of Object.entries(await notesOf(Object.fromEntries(alone))))
    assert.deepStrictEqual(
      r.text,
      MADE[FORMS[0]!.name]!.filter((k) => `x${k.section}` === file).map(
        ({ section, type, dataSize, attribute: a }) =>
          `  ${section}  GA ${type}: ${a.name}: ${a.value}${dataSize ? `, ${dataSize} bytes` : ""}`,
      ),
      file,
    );
});

const latin1 = (s: string) => Buffer.from(s, "latin1");
const SECTION = ".gnu.build.attributes";
const raw = (name: Buffer | string, type = OPEN): RawNote => ({
  name: typeof name === "string" ? latin1(name) : name,
  type,
  range: false,
});
const elf = (sections: Record<string, RawNote[]>) => buildNotesElf(FORMS[0]!, sections);

test("[-rea.tool/inspect_elf_notes] a note whose name goes on after its first zero byte, or a GNU build attribute that cannot be read, is listed with the name up to there, and the result says which note it is and is partial", async () => {
  const goesOn = (at: number) =>
    `the name of the note at ${at} in ${SECTION} goes on after its first zero byte; what follows is not shown`;
  const unknown = (at: number) =>
    `the note at ${at} in ${SECTION} could not be read as a GNU build attribute; its name is shown as it is`;
  const cases: Record<string, [RawNote, string, (at: number) => string]> = {
    "another owner": [raw("CORE\0more\0", 1), "CORE", goesOn],
    "another owner, a byte after zeros": [raw("GNU\0\0\0\x01", 3), "GNU", goesOn],
    "another type": [raw(nameField("*", "GOW", Buffer.of(0x2a, 0xc5)), 3), "GA*GOW", goesOn],
    "another owner with the type of a build attribute": [raw("LINUX\0x\0", OPEN), "LINUX", goesOn],
    "an unknown kind": [raw("GA?foo\0"), "GA?foo", unknown],
    "an unknown kind, with a value": [raw("GA?foo\0bar\0", FUNC), "GA?foo", goesOn],
    "attribute 9": [raw(nameField("*", 9, Buffer.of(5))), "GA*\x09\x05", unknown],
    "attribute 31": [raw(nameField("$", 31, "abc")), "GA$\x1fabc", unknown],
    "attribute 0": [raw(nameField("*", 0, Buffer.of(5))), "GA*", goesOn],
    "a name that is not printable": [raw("GA*G\x01W\0\x05\0"), "GA*G\x01W", goesOn],
    "a name that starts with a byte over 126": [raw("GA+\x7fGOW\0"), "GA+\x7fGOW", unknown],
    "nine number bytes": [raw(nameField("*", "GOW", Buffer.alloc(9, 1))), "GA*GOW", goesOn],
    "nine number bytes of a numbered attribute": [
      raw(nameField("*", 6, Buffer.alloc(9, 1))),
      `GA*\x06${"\x01".repeat(9)}`,
      unknown,
    ],
    "a name that never ends": [raw("GA+GOW"), "GA+GOW", unknown],
    // readelf shows 0x2a: it takes the last byte for the closing NUL
    "a number that is not closed": [raw("GA*GOW\0\x2a\xc5"), "GA*GOW", goesOn],
    "a text that is not closed": [raw("GA$\x013a1"), "GA$\x013a1", unknown],
    "more after the text": [raw("GA$\x013a1\0more\0"), "GA$\x013a1", goesOn],
    "more after true": [raw("GA+GOW\0more\0"), "GA+GOW", goesOn],
    "more after false": [raw("GA!\x08\x01\0"), "GA!\x08\x01", unknown],
    "no kind": [raw("GA\0"), "GA", unknown],
    "no attribute": [raw("GA*\0"), "GA*", unknown],
  };
  const good = raw(nameField("*", "GOW", Buffer.of(0x2a, 0xc5)));
  const files = Object.entries(cases).map(([, [bad]], i) => [`case-${i}`, elf({ [SECTION]: [good, bad, good] })]);
  const got = Object.values(await notesOf(Object.fromEntries(files)));
  for (const [i, [title, [bad, owner, say]]] of Object.entries(cases).entries()) {
    const { notes, coverage, limitations } = got[i]!;
    const [before, note, after] = notes;
    const typeName = owner === "GNU" ? "NT_GNU_BUILD_ID" : null;
    assert.deepStrictEqual([note!.owner, note!.type, note!.typeName], [owner, bad.type, typeName], title);
    assert.ok(!("attribute" in note!), title);
    assert.deepStrictEqual([coverage, limitations], ["partial", [say(note!.offset)]], title);
    for (const x of [before!, after!]) assert.deepStrictEqual(x.attribute, { name: "GOW", value: "0xc52a" }, title);
  }
});

test("[-rea.tool/inspect_elf_notes] many notes with more in their names give one sentence for each section, with their number; zeros after a name are no more of it", async () => {
  const more = [raw("CORE\0more\0", 1), raw("GA*GOW\0\x2a\xc5"), raw("GA?foo\0")];
  const many = Array.from({ length: 3000 }, (_, i) => more[i % 3]!);
  const got = await notesOf({
    many: elf({ ".a": many, ".b": many.slice(0, 4), ".c": [raw("CORE\0\0\0\0", 1)] }),
    zeros: elf({ ".c": [raw("CORE\0\0\0\0", 1), raw("GA+GOW\0\0\0"), raw("GA$GOW\0text\0\0\0"), raw("", 1)] }),
  });
  const at = (section: string, i: number) => got.many!.notes.filter((x) => x.in === section)[i]!.offset;
  assert.deepStrictEqual(got.many!.limitations, [
    `the names of 2000 notes in .a, the first at ${at(".a", 0)}, go on after their first zero byte; what follows is not shown`,
    `1000 notes in .a, the first at ${at(".a", 2)}, could not be read as GNU build attributes; their names are shown as they are`,
    `the names of 3 notes in .b, the first at ${at(".b", 0)}, go on after their first zero byte; what follows is not shown`,
    `the note at ${at(".b", 2)} in .b could not be read as a GNU build attribute; its name is shown as it is`,
  ]);
  assert.equal(got.many!.notes.length, 3005);
  assert.deepStrictEqual([got.zeros!.coverage, got.zeros!.limitations], ["complete", []]);
  assert.deepStrictEqual(
    got.zeros!.notes.map((x) => [x.owner, x.attribute?.value]),
    [
      ["CORE", undefined],
      ["GA", true],
      ["GA", "text"],
      ["", undefined],
    ],
  );
});

test("[-rea.tool/inspect_elf_notes] the name and the text of a GNU build attribute are given up to 4,096 bytes, and the result says when one was cut", async () => {
  const kept = "x".repeat(4096);
  const files = (n: number) => ({
    [`name-${n}`]: elf({ [SECTION]: [raw(nameField("+", "x".repeat(n)))] }),
    [`text-${n}`]: elf({ [SECTION]: [raw(nameField("$", 5, "x".repeat(n)))] }),
  });
  for (const [file, r] of Object.entries(await notesOf({ ...files(4096), ...files(4097) }))) {
    const want = file.startsWith("name") ? { name: kept, value: true } : { name: "tool", value: kept };
    assert.deepStrictEqual(r.notes[0]!.attribute, want, file);
    const said = file.endsWith("7") ? ["1 names are cut: a name is kept to 4096 bytes"] : [];
    assert.deepStrictEqual(
      [r.coverage, r.limitations.map((l) => l.replace(/ \(UTF-16.*/, ""))],
      [said.length ? "partial" : "complete", said],
    );
  }
});

async function goFuncs(path: string, workspace = EXTRA): Promise<GoFunc[]> {
  const out: GoFunc[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const r = await runOperation("inventory.go", { path, offset, limit: 10_000 }, { workspace });
    const d = r.data as { items: GoFunc[]; page: { next: number | null } };
    out.push(...d.items);
    offset = d.page.next;
  }
  return out;
}

test("[+rea.tool/inspect_go_binary] [+leanrea/LEAN-C21] [+leanrea/LEAN-C28] build information equals Go's debug/buildinfo on Linux and Windows binaries", async () => {
  for (const [file, k] of Object.entries(GO)) {
    const r = await runOperation("inventory.go", { path: file, limit: 1 }, { workspace: EXTRA });
    const d = r.data as Any;
    assert.equal(d.go, true);
    const bi = d.buildInfo;
    const mod = (m: Any) => (m ? { path: m.path, version: m.version, sum: m.sum ?? "" } : null);
    assert.equal(bi.goVersion, k.goVersion, file);
    assert.equal(bi.path, k.path, file);
    assert.deepStrictEqual(mod(bi.main), mod(k.main), file);
    assert.deepStrictEqual(
      bi.deps.map((x: Any) => ({ ...mod(x), replace: mod(x.replace) })),
      k.deps.map((x: Any) => ({ ...mod(x), replace: mod(x.replace) })),
      file,
    );
    assert.deepStrictEqual(
      bi.settings.map((s: Any) => [s.key, s.value]),
      k.settings,
      file,
    );
    assert.equal(r.coverage, "complete");
  }
});

test("[-rea.tool/inspect_go_binary] [-leanrea/LEAN-C21] [-leanrea/LEAN-C28] a non-Go binary says so; a damaged pclntab is reported, not guessed", async () => {
  const c = (await runOperation("inventory.go", { path: "hello-x86_64-linux-gnu.2.28-s" }, { workspace: BIN }))
    .data as Any;
  assert.equal(c.go, false);
  assert.equal(c.buildInfo, null);
  await assert.rejects(
    runOperation("inventory.go", { path: "lib-wasm32-freestanding-s.wasm" }, { workspace: BIN }),
    refused,
  );
  const dir = mkdtempSync(join(tmpdir(), "reax-go-"));
  try {
    const b = Buffer.from(readFileSync(join(EXTRA, "go-hello-x86_64-windows.exe")));
    // break every pclntab header magic (0xfffffff1, little-endian)
    for (
      let at = b.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff]));
      at >= 0;
      at = b.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff]), at + 1)
    )
      b[at] = 0;
    writeFileSync(join(dir, "broken.exe"), b);
    copyFileSync(join(EXTRA, "go-hello-x86_64-linux"), join(dir, "ok"));
    const r = await runOperation("inventory.go", { path: "broken.exe" }, { workspace: dir });
    assert.equal((r.data as Any).go, true, "the build information still identifies Go");
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join(" "), /no pclntab/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The headers of a PE program as `llvm-objcopy --only-keep-debug` leaves them: its sections have their sizes in memory
 * and no bytes in the file. `change` is applied to each section's header. */
function headersOnly(program: Buffer, change: (header: Buffer, i: number) => void = () => {}): Buffer {
  const pe = program.readUInt32LE(0x3c);
  const first = pe + 24 + program.readUInt16LE(pe + 20);
  const count = program.readUInt16LE(pe + 6);
  const b = Buffer.from(program.subarray(0, first + count * 40));
  for (let i = 0; i < count; i++) {
    const header = b.subarray(first + i * 40, first + (i + 1) * 40);
    header.writeUInt32LE(0, 16); // SizeOfRawData
    header.writeUInt32LE(0, 20); // PointerToRawData
    change(header, i);
  }
  return b;
}

test("[-rea.tool/inspect_go_binary] a PE file that lists a program's code without its bytes, as one with only the debug information of a Go program does, is not said to be no Go binary: it is not known, and the result says that it could not be searched in full", async () => {
  const NOT_SEARCHED =
    "the program's code has no bytes in this file, so it could not be searched in full for Go's build information and function table";
  const go = readFileSync(join(EXTRA, "go-hello-x86_64-windows.exe"));
  const hello = readFileSync(join(BIN, "hello-x86_64-windows-gnu-s.exe"));
  const [EXECUTE, FLAGS] = [0x20000000, 36];
  const dir = mkdtempSync(join(tmpdir(), "reax-go-"));
  try {
    const ask = async (b: Buffer) => {
      writeFileSync(join(dir, "x"), b);
      const r = await runOperation("inventory.go", { path: "x" }, { workspace: dir });
      return [(r.data as Any).go, r.coverage, r.limitations, r.text];
    };
    const no = [false, "complete", [], "x: not a Go binary (no build information and no pclntab)"];
    for (const b of [headersOnly(go), headersOnly(hello)])
      assert.deepEqual(await ask(b), [null, "partial", [NOT_SEARCHED], "x: not known to be a Go binary"]);
    assert.deepEqual(await ask(hello), no, "a program that is none");
    // no code is listed, as in a DLL that holds only resources, or its section is empty
    const data = headersOnly(go, (h) => h.writeUInt32LE((h.readUInt32LE(FLAGS) & ~EXECUTE) >>> 0, FLAGS));
    assert.deepEqual(await ask(data), no, "no executable section");
    const empty = headersOnly(go, (h) => h.writeUInt32LE(0, 8));
    assert.deepEqual(await ask(empty), no, "sections without a size");
    // of two sections with code one has bytes in the file
    const some = headersOnly(go, (h, i) => {
      if (i !== 1) return;
      h.writeUInt32LE(EXECUTE, FLAGS);
      h.writeUInt32LE(16, 16);
      h.writeUInt32LE(0x40, 20);
    });
    assert.deepEqual(await ask(some), no, "code that is in the file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[+leanrea/LEAN-T10] every function of a stripped Go binary, with its entry, equals Go's debug/gosym", async () => {
  for (const [file, k] of Object.entries(GO)) {
    const funcs = await goFuncs(file);
    assert.deepStrictEqual(digestRows(funcs.map((f) => ({ name: f.name, entry: f.entry }))), k.funcs, file);
    assert.deepStrictEqual(
      funcs.filter((f) => f.name.startsWith("main.")),
      k.mainFuncs,
      file,
    );
    if (k.nm) continue; // it keeps its symbol table: go-address.test.ts compares the two
    // stripped: the symbol table is empty, yet main.main is found
    const syms = (await runOperation("inventory.symbols", { path: file, search: "main.main" }, { workspace: EXTRA }))
      .data as { page: { total: number } };
    assert.equal(syms.page.total, 0, `${file} has no symbol table`);
  }
});

test("[-leanrea/LEAN-T10] a search for a function the binary lacks finds nothing", async () => {
  const r = (
    await runOperation("inventory.go", { path: "go-hello-x86_64-linux", search: "main.nothere" }, { workspace: EXTRA })
  ).data as { page: { total: number } };
  assert.equal(r.page.total, 0);
});

const RES = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "resources.json"), "utf8")).files as Record<
  string,
  Any
>;

test("[+rea.tool/inspect_pe_resources] the resource tree equals llvm-readobj's, and version, strings and manifest equal pefile's", async () => {
  let n = 0;
  for (const [key, k] of Object.entries(RES)) {
    const extra = key.startsWith("extra/");
    const path = extra ? key.slice(6) : key;
    const r = await runOperation("inventory.resources", { path }, { workspace: extra ? EXTRA : BIN });
    const d = r.data as Any;
    assert.deepStrictEqual(
      d.resources.map((x: Any) => ({ type: x.type, name: x.name, language: x.language, rva: x.rva, size: x.size })),
      k.tree,
      key,
    );
    const p = k.pefile;
    if (p.version) {
      assert.deepStrictEqual(
        {
          fileVersion: d.version.fileVersion,
          productVersion: d.version.productVersion,
          fileOs: d.version.fileOs,
          fileType: d.version.fileType,
          strings: d.version.strings,
          translations: d.version.translations,
        },
        p.version,
        key,
      );
    } else assert.equal(d.version, null, key);
    assert.deepStrictEqual(d.strings, p.strings, key);
    assert.equal(d.manifest, p.manifest, key);
    assert.equal(r.coverage, "complete");
    n += d.resources.length;
  }
  assert.ok(n >= 3, `${n} resources compared`);
});

test("[-rea.tool/inspect_pe_resources] a non-PE file is refused; a resource directory that loops is read once and reported", async () => {
  await assert.rejects(
    runOperation("inventory.resources", { path: "hello-aarch64-macos-s" }, { workspace: BIN }),
    refused,
  );
  const dir = mkdtempSync(join(tmpdir(), "reax-rsrc-"));
  try {
    const b = Buffer.from(readFileSync(join(EXTRA, "rsrc-x86_64-windows.exe")));
    // point the first type entry's subdirectory back at the root directory
    const k = RES["extra/rsrc-x86_64-windows.exe"].tree[0];
    const rsrc = b.indexOf(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0]));
    assert.ok(rsrc > 0 && k, "found the resource root");
    b.writeUInt32LE(0x80000000, rsrc + 16 + 4);
    writeFileSync(join(dir, "loop.exe"), b);
    const r = await runOperation("inventory.resources", { path: "loop.exe" }, { workspace: dir });
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join(" "), /repeated or cut/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MACHO = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "macho.json"), "utf8")).files as Record<
  string,
  Any[]
>;
/** Versions compare as numbers, so llvm's "13.0" equals reax's "13.0.0". */
const ver = (v: string) =>
  v
    .split(".")
    .map(Number)
    .join(".")
    .replace(/(\.0)+$/, "");

test("[+rea.tool/inspect_macho] every slice's header and load commands equal llvm-objdump's", async () => {
  let n = 0;
  for (const [file, slices] of Object.entries(MACHO)) {
    const d = (await runOperation("inventory.macho", { path: file }, { workspace: BIN })).data as Any;
    assert.equal(d.slices.length, slices.length, file);
    for (const [i, k] of slices.entries()) {
      const s = d.slices[i];
      assert.equal(s.header.filetype, k.filetype, file);
      // the flags are a set; llvm-objdump prints them in its own order
      assert.deepStrictEqual([...s.header.flags].sort(), [...k.flags].sort(), file);
      assert.equal(s.header.ncmds, k.ncmds, file);
      assert.equal(s.header.sizeofcmds, k.sizeofcmds, file);
      assert.deepStrictEqual(
        s.loadCommands.map((c: Any) => c.cmd),
        k.cmds.map((c: Any) => c.cmd),
        file,
      );
      for (const [j, kc] of k.cmds.entries())
        for (const [field, want] of Object.entries(kc.fields as Record<string, string>)) {
          const got = String(s.loadCommands[j].fields[field]);
          const same = /Version$|^(sdk|minos|version)$/.test(field) ? ver(got) === ver(want) : got === want;
          assert.ok(same, `${file} ${s.arch} ${kc.cmd}.${field}: ${got} vs ${want}`);
          n++;
        }
    }
  }
  assert.ok(n >= 100, `${n} fields compared`);
});

test("[-rea.tool/inspect_macho] a file that is not Mach-O is refused; cut load commands are reported", async () => {
  await assert.rejects(
    runOperation("inventory.macho", { path: "lib-x86_64-linux-gnu.2.28-s.so" }, { workspace: BIN }),
    refused,
  );
  const dir = mkdtempSync(join(tmpdir(), "reax-macho-"));
  try {
    const b = Buffer.from(readFileSync(join(BIN, "hello-x86_64-macos-s")));
    b.writeUInt32LE(0x7fffffff, 32 + 4); // the first load command claims an impossible size
    writeFileSync(join(dir, "cut"), b);
    const r = await runOperation("inventory.macho", { path: "cut" }, { workspace: dir });
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join(" "), /impossible size/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[+rea.tool/inspect_signature] every signed slice's code pages hash to the values its CodeDirectory records", async () => {
  let pages = 0;
  for (const file of Object.keys(MACHO)) {
    const d = (await runOperation("inventory.macho", { path: file }, { workspace: BIN })).data as Any;
    for (const s of d.slices) {
      const lc = s.loadCommands.find((c: Any) => c.cmd === "LC_CODE_SIGNATURE");
      assert.equal(!!s.signature, !!lc, `${file} ${s.arch}: signature iff LC_CODE_SIGNATURE`);
      if (!s.signature) continue;
      assert.equal(s.signature.offset, lc.fields.dataoff);
      const cd = s.signature.codeDirectories[0];
      assert.ok(cd.codeSlots > 0);
      assert.equal(cd.pagesVerified, cd.codeSlots, `${file} ${s.arch}`);
      // zig's linker signs ad hoc: no certificate, flags say so
      assert.deepStrictEqual(cd.flags, ["adhoc", "linker-signed"]);
      assert.equal(s.signature.cms, false);
      pages += cd.codeSlots;
    }
  }
  assert.ok(pages >= 12, `${pages} pages verified`);
});

test("[-rea.tool/inspect_signature] a changed byte inside a signed page fails its hash, and is reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-sig-"));
  try {
    const b = Buffer.from(readFileSync(join(BIN, "hello-aarch64-macos-s")));
    b[0x700] = b[0x700]! ^ 0xff; // inside __TEXT, the second page
    writeFileSync(join(dir, "tampered"), b);
    const r = await runOperation("inventory.macho", { path: "tampered" }, { workspace: dir });
    const cd = (r.data as Any).slices[0].signature.codeDirectories[0];
    assert.equal(cd.pagesVerified, cd.codeSlots - 1);
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join(" "), /1 of \d+ code pages do not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
