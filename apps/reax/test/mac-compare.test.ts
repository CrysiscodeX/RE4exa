// The rules of scripts/mac-compare.ts that need a file of their own: bytes are added to the small dylib
// of mac-tiny.ts, and the tools' texts say what they would of it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Compared,
  compareFile,
  misplaced,
  parsePlist,
  placeOf,
  reaxRow,
  symbolRow,
} from "../scripts/mac-compare.ts";
import { sectionRanges } from "../scripts/oracle-layout.ts";
import { change, compared, factsOf, grown, printed, TEXTS, type Texts, TINY, tallied, temp } from "./mac-tiny.ts";
import { type Load, parseLoad, parseSymbols } from "./mac-tools.ts";

const refuses = (read: () => unknown, why: RegExp) => assert.throws(read, why);

test("a symbol outside the section it says it belongs to names only its own address", async () => {
  // a stripped program: __mh_execute_header says __text and is the segment's first byte
  const more = Buffer.alloc(64);
  for (const [i, [strx, type, sect, desc]] of [[1, 0x0f, 1, 0x10] as const, [21, 0x01, 0, 0x100] as const].entries()) {
    more.writeUInt32LE(strx, i * 16);
    more.set([type, sect], i * 16 + 4);
    more.writeUInt16LE(desc, i * 16 + 6);
  }
  more.write("__mh_execute_header\0_from_lib\0", 33);
  const at = TINY.length;
  const load = grown("header.dylib", more, [
    [6, "symoff", 8, at],
    [6, "nsyms", 12, 2],
    [6, "stroff", 16, at + 32],
    [6, "strsize", 20, 32],
  ]);
  const symbols = `${"0".repeat(16)} 0f 01 0010 00000001 __mh_execute_header\n${"0".repeat(16)} 01 00 0100 00000015 _from_lib\n`;
  const c = await compareFile(factsOf({ ...TEXTS, load, symbols }, "header.dylib"), temp);
  assert.deepEqual(printed(c), []);
  assert.ok(c.checks.find((x) => x.question === "read.symbol address")!.values > 3);
});

test("[-RX-1/mac-system] of a file without an exports trie reax has to count the external symbols that nm says it defines, and a count that is wrong by one is reported", async () => {
  // the command of the trie becomes one that says nothing of exports, and dyld_info's text lists none
  const load = grown("trieless.dylib", Buffer.alloc(16), [[5, "cmd", 0, 0x1e]]);
  const none = "/tmp/tiny.dylib [arm64]:\n    -exports:\n        offset      symbol\n";
  const texts = { ...change("load", "cmd 30\n", "cmd LC_SEGMENT_SPLIT_INFO\n", { ...TEXTS, load }), exports: none };
  const ask = (t: Texts) => compareFile(factsOf(t, "trieless.dylib"), temp);
  const c = await ask(texts);
  assert.deepEqual(printed(c), []);
  assert.ok(c.checks.some((x) => x.question === "exports" && x.values > 0));
  // the library defines _spare, _run and _number; nm's text says two of them, and four with _helper
  const symbol = (type: string, name: string) => `${type} 01 0000 000000${name}`;
  for (const [count, from, to] of [
    [2, symbol("0f", "11 _run"), symbol("0e", "11 _run")],
    [4, symbol("0e", "02 _helper"), symbol("0f", "02 _helper")],
  ] as const) {
    const { checks } = await ask(change("symbols", from, to, texts));
    const { differences } = checks.find((x) => x.question === "exports")!;
    assert.deepEqual(differences, [`the list's count: reax 3, otool ${count}`]);
  }
});

const atAddresses = (c: Compared) => c.checks.find((x) => x.question === "read.symbol address")!.differences;

test("[-RX-1/mac-system] no symbol is expected behind the start of another function, and a reax that gives one there, or none where the nearest may name the address, is reported", async () => {
  // _helper as a debugger entry (N_FUN): a function starts at 0x420, and the nearest symbol below it is _spare
  const table = Buffer.from(TINY.subarray(49320, 49400));
  table.writeUInt8(0x24, 4);
  const load = grown("nameless.dylib", table, [[6, "symoff", 8, TINY.length]]);
  const nameless = change("symbols", "0e 01 0000 00000002 _helper", "24 01 0000 00000002 _helper", { ...TEXTS, load });
  const asked: string[] = [];
  const ask = (t: Texts) => compareFile(factsOf(t, "nameless.dylib"), temp, (what) => asked.push(what));
  const c = await ask(nameless);
  assert.deepEqual(printed(c), []);
  // the start itself, the middle of __text and the function's last byte; reax calls them after the start, sub_420
  for (const at of ["0x420", "0x43c", "0x43f"])
    assert.ok(asked.includes(`read.symbol {"address":"${at}","arch":"aarch64"}`), `${at} was not asked about`);
  assert.ok(c.checks.find((x) => x.question === "read.symbol label")!.values > 3);

  // tools that know of no start there: then _spare names what follows it, and reax gives no symbol
  const none = atAddresses(await ask(change("starts", "        0x00000420  _helper\n", "", nameless)));
  for (const line of ["0x43c symbol: reax none, nm 0x408", "0x43c symbolDelta: reax none, nm 52"])
    assert.ok(none.includes(line), `${line}\n${none.join("\n")}`);

  // tools that know of a start reax does not list: reax names what follows it after _spare
  const start = "        0x00000414  \n        0x00000420";
  const wrong = atAddresses(await compared(change("starts", "        0x00000420", start)));
  for (const line of ["0x414 symbol: reax 0x408, nm none", "0x41f symbolDelta: reax 23, nm none"])
    assert.ok(wrong.includes(line), `${line}\n${wrong.join("\n")}`);
});

test("without the tools' list of functions only a symbol at the address itself is compared, and a note counts the others", async () => {
  // nm has _helper in the middle of __text, where reax has no symbol
  const moved = change("symbols", "0000000000000420", "000000000000043c");
  const c = await compared({ ...moved, starts: "unknown option\n" });
  assert.deepEqual(atAddresses(c), ["0x43c symbol: reax 0x420, nm 0x43c", "0x43c symbolDelta: reax 28, nm 0"]);
  // of the 20 addresses three have a symbol: 0x43c, and the first bytes of __text and __data
  assert.equal(c.checks.find((x) => x.question === "read.symbol address")!.values, 20);
  assert.deepEqual(c.notes, ["the symbol of 17 addresses was not compared, because the list of functions was not"]);
  assert.ok(!c.checks.some((x) => x.question === "read.symbol label"), "what an address is called was not compared");
});

/** Segments and their sections as llvm-objdump 18 lists them: name, address, size, place in the file, and for a
 * segment its bytes there, for a section its flags. */
type Row = [name: string, addr: bigint, size: number, offset: number, last?: number];
const tables = (list: readonly (readonly [Row, ...Row[]])[]): Load => ({
  commands: [],
  segments: list.map(([[name, addr, size, offset, fileSize = 0]]) => ({ name, addr, size, offset, fileSize, prot: 5 })),
  sections: list.flatMap(([[segment], ...rows]) =>
    rows.map(([name, addr, size, offset, flags = 0]) => ({ segment, name, addr, size, offset, flags })),
  ),
});
/** ripgrep's dSYM for arm64. dsymutil kept one section of __TEXT and gave the segment the place of its bytes. */
const DSYM = tables([
  [
    ["__TEXT", 0n, 0x524000, 12288, 496240],
    ["__text", 0x958n, 0x301450, 0, 0x80000400],
    ["__eh_frame", 0x4a9620n, 0x79270, 12288],
  ],
  [
    ["__DATA", 0x528000n, 0x6c000, 0],
    ["__data", 0x58f370n, 0xc70, 0],
    ["__bss", 0x590288n, 0x128, 0, 1],
  ],
  [["__LINKEDIT", 0x594000n, 0x2000, 4096, 7497]],
  [
    ["__DWARF", 0x596000n, 0x1000, 512000, 158],
    ["__debug_abbrev", 0x596000n, 1, 512000],
    ["__debug_str", 0x596001n, 1, 512001],
  ],
]);
/** A Go program for macOS on x86_64: __DWARF has bytes in the file and no memory. */
const GO = tables([
  [
    ["__TEXT", 0x100000000n, 0x15b000, 0, 1421312],
    ["__text", 0x100001b00n, 0xa454d, 6912, 0x80000400],
  ],
  [["__LINKEDIT", 0x1001ae000n, 0x21000, 2482176, 134352]],
  [
    ["__DWARF", 0n, 0, 1609728, 870785],
    ["__zdebug_line", 0x1001cd000n, 0x26b79, 1609728],
    ["__zdebug_aranges", 0x1001f3b79n, 0x24e1, 1768313],
  ],
]);

test("[-RX-1/mac-system] an address of a dSYM is where its own section is in the file, and a section that its segment does not load has no address", () => {
  const at = (l: Load, a: bigint, dsym = false) => {
    const { seg, sec, offset } = placeOf(l, a, dsym);
    return [seg?.name, sec?.name, offset];
  };
  for (const [a, ...place] of [
    [0x10n, "__TEXT", undefined, null],
    [0x958n, "__TEXT", "__text", null],
    [0x4a9620n, "__TEXT", "__eh_frame", 12288],
    [0x52288fn, "__TEXT", "__eh_frame", 12288 + 496239],
    [0x522890n, "__TEXT", undefined, null],
    [0x58f370n, "__DATA", "__data", null],
    [0x590288n, "__DATA", "__bss", null],
    [0x594003n, "__LINKEDIT", undefined, 4099],
    [0x596001n, "__DWARF", "__debug_str", 512001],
    [0x597000n, undefined, undefined, null],
  ] as const)
    assert.deepEqual(at(DSYM, a, true), place, `0x${a.toString(16)}`);
  // here the segment's place is that of its addresses
  assert.deepEqual(at(DSYM, 0x958n), ["__TEXT", "__text", 14680]);
  assert.deepEqual(at(GO, 0x100001b00n), ["__TEXT", "__text", 6912]);
  assert.deepEqual(at(GO, 0x1001cd000n), ["__LINKEDIT", undefined, 2609152]);
  assert.deepEqual(at(GO, 0x1001f3b79n), [undefined, undefined, null]);
  assert.equal(
    misplaced(GO, 0x1001cd000n, 0x100001b00n),
    "otool puts it in __LINKEDIT, in no section and that symbol in __TEXT,__text",
  );
  // an object file has one segment, without a name, for the sections of all
  const object = tables([[["", 0n, 0x100, 400, 0x100]]]);
  object.sections.push({ ...GO.sections[0]!, addr: 0x10n, size: 4, offset: 416 });
  assert.deepEqual(at(object, 0x12n), ["", "__text", 418]);
});

const differences = (c: Compared) => c.checks.flatMap((x) => x.differences.map((d) => `${x.question}: ${d}`));

test("[-RX-1/mac-system] a reax that places what a dSYM leaves out, or that finds an address in a section that is not loaded, is reported", async () => {
  // the tools say that the dylib is a dSYM that keeps the bytes of __stubs, elsewhere
  const dsym = change("load", "offset 1136", "offset 50", change("load", "offset 1032", "offset 0"));
  const wrong = differences(await compared(change("header", "      DYLIB", "       DSYM", dsym)));
  for (const line of [
    "sections: __TEXT,__text: reax 0x408 104 bytes file 1032+104 regular 0x80000400, otool 0x408 104 bytes not in the file regular 0x80000400",
    "read.address: 0x0 offset: reax 0, otool none",
    "read.address: 0x408 offset: reax 1032, otool none",
    "read.address: 0x470 offset: reax 1136, otool 50",
    "read.address: offset 50 address: reax 0x32, otool 0x470",
    "read.address: offset 50 section: reax none, otool __stubs",
    "read.symbol address: 0x408 offset: reax 1032, otool none",
    "read.symbol name: _run: reax 0x440 function global __TEXT,__text - offset 1088, nm 0x440 function global __TEXT,__text - offset none",
  ])
    assert.ok(wrong.includes(line), `${line}\n${wrong.join("\n")}`);
  // the tools say that __data is a section of a segment that is not loaded
  const unloaded = change("load", "  sectname __data\n   segname __DATA\n", "  sectname __data\n   segname __DWARF\n");
  const go = differences(await compared(unloaded));
  for (const line of [
    "read.address: 0x8002 section: reax __data, otool none",
    "read.address: offset 32770 section: reax __data, otool none",
  ])
    assert.ok(go.includes(line), `${line}\n${go.join("\n")}`);
});

/** A dSYM made of the dylib, and the tools' texts about it: __stubs stands for __eh_frame, the only section of __TEXT
 * whose bytes are kept. */
function smallDsym(): Texts {
  const load = grown(
    "tiny.dsym",
    Buffer.alloc(0),
    [
      [0, "fileoff", 40, 1136],
      [0, "filesize", 48, 24],
      [0, "offset", 120, 0],
    ],
    10,
  );
  return change("header", "      DYLIB", "       DSYM", { ...TEXTS, load });
}

test("[+RX-1/mac-system] every answer about the small dSYM is the tools'", async () => {
  assert.deepEqual(printed(await compareFile(factsOf(smallDsym(), "tiny.dsym"), temp)), []);
});

test("[+RX-1/mac-system] in an object file each section is where its own offset says, also when the segment says otherwise, as in one that Go's linker writes; where the two agree, what is in no section is where the segment says", async () => {
  // the dylib as an object file: with a segment that starts 16 bytes further on than its sections say, and as it is
  for (const [name, start] of [
    ["moved.o", false],
    ["plain.o", true],
  ] as const) {
    const load = grown(name, Buffer.alloc(0), start ? [] : [[0, "fileoff", 40, 16]], 1);
    const texts = change("header", "      DYLIB", "     OBJECT", { ...TEXTS, load });
    const asked: string[] = [];
    const c = await compareFile(factsOf(texts, name), temp, (what) => asked.push(what));
    // the start of a section, and that of the segment, which is in none: only the second file has a place for it
    assert.ok(asked.includes('read.address {"offset":1136,"arch":"aarch64"}'), asked.join("\n"));
    assert.equal(asked.includes('read.address {"offset":0,"arch":"aarch64"}'), start, asked.join("\n"));
    for (const question of ["read.address", "read.symbol address", "read.symbol name"])
      assert.deepEqual(c.checks.find((x) => x.question === question)?.differences, [], `${name}: ${question}`);
  }
});

test("[-RX-1/mac-system] a section at offset 0 is not in the file, also when its segment has bytes there, and the one that has them is asked about", async () => {
  const asked: string[] = [];
  const texts = smallDsym();
  const c = await compareFile(factsOf(texts, "tiny.dsym"), temp, (what) => asked.push(what));
  const sections = c.checks.find((x) => x.question === "sections")!;
  assert.deepEqual([sections.values, sections.differences], [4, []]);
  for (const place of ['"address":"0x470"', '"offset":1136'])
    assert.ok(asked.includes(`read.address {${place},"arch":"aarch64"}`), `${place} was not asked about`);
  // it is also asked about when there are too many sections for each to be
  asked.length = 0;
  const block = "Section\n  sectname __got\n   segname __DATA_CONST\n";
  const others = Array.from(
    { length: 9 },
    (_, i) => `${block} addr 0x410${i}\n size 1\n offset ${16640 + i}\n flags 0\n`,
  );
  const many = change("load", "nsects 1\n    flags 0x10\n", `nsects 10\n    flags 0x10\n${others.join("")}`, texts);
  await compareFile(factsOf(many, "tiny.dsym"), temp, (what) => asked.push(what));
  assert.ok(asked.includes('read.address {"address":"0x470","arch":"aarch64"}'), asked.join("\n"));
  // the answer key for the entropy of each section leaves the same ones out
  const kept = { name: "__eh_frame", type: 11, offset: 1136, size: 24 };
  const key = { slices: [{ arch: "arm64", segments: [], sections: [{ ...kept, name: "__text", offset: 0 }, kept] }] };
  assert.deepEqual(sectionRanges(key, "macho", [64]), [[["__eh_frame", 1200, 24]]]);
});

test("[+RX-1/mac-system] an undefined symbol that nm lists twice is one import, as reax gives it", async () => {
  const more = Buffer.alloc(64);
  for (const o of [0, 16]) more.writeUInt32LE(1, o);
  for (const o of [0, 16]) more.set([0x01, 0, 0, 0x01], o + 4); // external and undefined, from the first library
  more.write("_from_lib\0", 33);
  const at = TINY.length;
  const load = grown("twice.dylib", more, [
    [6, "symoff", 8, at],
    [6, "nsyms", 12, 2],
    [6, "stroff", 16, at + 32],
    [6, "strsize", 20, 32],
  ]);
  const symbols = `${"0".repeat(16)} 01 00 0100 00000001 _from_lib\n`.repeat(2);
  const c = await compareFile(factsOf({ ...TEXTS, load, symbols }, "twice.dylib"), temp);
  assert.deepEqual(printed(c), []);
  assert.ok(c.checks.some((x) => x.question === "imports"));
});

test("an indirect symbol, which reax gives as defined and without an address, is nm's", () => {
  // llvm-nm 18's line for one
  const line = "0000000000000002 0b 00 0000 00000028 _alias (indirect for 0000000000000002 _helper)\n";
  const nm = symbolRow(parseSymbols(line)[0]!, parseLoad(TEXTS.load), []);
  const row = { name: "_alias", addr: null, size: null, kind: "other", bind: "global", defined: true, section: null };
  assert.deepEqual(reaxRow(row, []), nm);
  for (const other of [{ addr: "0x2" }, { defined: false }, { section: "*COM*", size: 2 }])
    assert.notEqual(reaxRow({ ...row, ...other }, [])[1], nm[1]);
});

test("entitlements are equal when they say the same, in whatever order their keys are", async () => {
  // as a Mac's codesign embedded them in the first run, and as it then printed them
  const [task, jit] = ["get-task-allow", "cs.allow-jit"].map((k) => `<key>com.apple.security.${k}</key><true/>`);
  const text = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${task}${jit}</dict></plist>\n`;
  const directory = TINY.subarray(49456 + TINY.readUInt32BE(49456 + 16)).subarray(0, 520);
  const more = Buffer.alloc(28 + 520 + 8 + text.length);
  // a signature of two parts: the CodeDirectory the dylib has, and the entitlements
  [0xfade0cc0, more.length, 2, 0, 28, 5, 548].forEach((v, i) => {
    more.writeUInt32BE(v, i * 4);
  });
  directory.copy(more, 28);
  more.writeUInt32BE(0xfade7171, 548);
  more.writeUInt32BE(8 + text.length, 552);
  more.write(text, 556);
  const load = grown("entitled.dylib", more, [
    [15, "dataoff", 8, TINY.length],
    [15, "datasize", 12, more.length],
  ]);
  const lines = async (entitlements: string) =>
    printed(await compareFile(factsOf({ ...TEXTS, load, entitlements }, "entitled.dylib"), temp));
  const sorted = `<plist version="1.0"><dict>${jit}${task}</dict></plist>\0`;
  assert.deepEqual(await lines(sorted), []);
  const wrong = await lines(sorted.replace("allow-jit</key><true/>", "allow-jit</key><false/>"));
  assert.deepEqual(
    [wrong.length, /[^ ]+: reax .*$/.exec(wrong[0]!)?.[0]],
    [1, "com.apple.security.cs.allow-jit: reax true, codesign false"],
  );
  assert.match((await lines(""))[0]!, /entitlements: reax \{"com\.apple.*: true\}, codesign none$/);
  // what the comparison cannot read is a failed tool, or a difference when it is reax's text
  assert.match((await lines(sorted.replaceAll("true", "yes")))[0]!, /entitlements: TOOL FAILED codesign: not a prop/);
});

test("a property list is read by its content, and what is not one is refused", () => {
  const read = (xml: string) => parsePlist(`<plist version="1.0">${xml}</plist>`);
  for (const [a, b] of [
    [
      "<dict><key>a</key><true/><key>b</key><false/></dict>",
      "<dict>\n<key>b</key><false />\n<!-- c --><key>a</key><true></true></dict>",
    ],
    ["<string>&lt;&amp;&#38;&#x26;&quot;&apos;&gt;</string>", "<string>&#60;&amp;&amp;&amp;\"'></string>"],
    [
      "<array><integer>16</integer><integer>-3</integer></array>",
      "<array><integer>0x10</integer><integer> -0003 </integer></array>",
    ],
    [
      "<array><real>1.5</real><data>YWI=</data><string/></array>",
      "<array><real>+1.50e0</real><data>\n Y W\nI=</data><string></string></array>",
    ],
  ] as const)
    assert.deepEqual(read(a), read(b));
  const different = ["<string>1</string>", "<string> 1</string>", "<integer>1</integer>", "<real>1</real>", "<true/>"];
  different.push("<date>2024-02-29T10:00:00Z</date>", "<data>MQ==</data>", "<array/>", "<dict/>");
  different.push(
    "<array><true/><false/></array>",
    "<array><false/><true/></array>",
    "<dict><key>1</key><true/></dict>",
  );
  for (const [i, a] of different.entries())
    for (const b of different.slice(i + 1)) assert.notDeepEqual(read(a), read(b), `${a} ${b}`);
  assert.deepEqual([parsePlist(""), parsePlist("\n\0\0")], [null, null]);
  for (const [xml, why] of [
    ["<dict><key>a</key><true/><key>a</key><true/></dict>", /the key "a" again/],
    ["<dict><string>a</string></dict>", /no <key>/],
    ["<dict><key>a</key></dict>", /no value/],
    ["<array><true/>", /no value/],
    ["<string>a & b</string>", /the entity & b/],
    ["<string>&nbsp;</string>", /the entity &nbsp;/],
    ["<string>&#xD800;</string>", /the entity/],
    ["<string>&toString;</string>", /the entity/],
    ["<string><![CDATA[a]]></string>", /<string> holds more than text/],
    ['<string x="1">a</string>', /attributes of <string>/],
    ["<integer>1.5</integer>", /<integer> holds "1\.5"/],
    ["<real>nan</real>", /<real> holds/],
    ["<date>2023-02-29T10:00:00Z</date>", /no date/],
    ["<data>YWI</data>", /<data> holds/],
    ["<true>x</true>", /<true> holds/],
    ["<set/>", /<set>/],
    ["<true/><true/>", /more than one value/],
    [`${"<array>".repeat(200)}${"</array>".repeat(200)}`, /more than 100 levels/],
    ["", /no value/],
  ] as const)
    refuses(() => read(xml), why);
  refuses(() => parsePlist("<dict/>"), /no <plist>/);
  refuses(() => parsePlist("<plist><true/></plist> x"), /text after <\/plist>/);
  refuses(() => parsePlist('<?xml version="1.0" encoding="UTF-16"?><plist><true/></plist>'), /no <plist>/);
});

test("a name longer than reax keeps is compared by its start, only in a partial answer that says so, and counted", async () => {
  // the 4,096th byte is the first of a character's two
  const long = `_${"x".repeat(4094)}\u00e9_and_more`;
  const names = ["_helper", "_spare", long, "_number", "_from_lib"];
  const entries = [
    [0x420, 0x0e, 1, 0],
    [0x408, 0x0f, 1, 0x80],
    [0x440, 0x0f, 1, 0],
    [0x8000, 0x0f, 4, 0],
    [0, 1, 0, 0x100],
  ] as const;
  const table = Buffer.alloc(80);
  const strings = Buffer.from(`\0${names.join("\0")}\0`);
  for (const [i, [value, type, sect, desc]] of entries.entries()) {
    table.writeUInt32LE(strings.indexOf(`\0${names[i]}\0`) + 1, i * 16);
    table.set([type, sect], i * 16 + 4);
    table.writeUInt16LE(desc, i * 16 + 6);
    table.writeUInt32LE(value, i * 16 + 8);
  }
  // the exports: the long label first, then the two short ones
  const leb = (v: number) => Buffer.from([(v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, v >> 14]);
  const edges = (
    [
      [long, 0, 0x440],
      ["_number", 0, 0x8000],
      ["_spare", 4, 0x408],
    ] as const
  ).map(
    ([label, flags, at]) =>
      [Buffer.from(`${label}\0`), Buffer.concat([Buffer.from([4, flags]), leb(at), Buffer.from([0])])] as const,
  );
  const root = 2 + edges.reduce((n, [label]) => n + label.length + 3, 0);
  const trie = Buffer.concat([
    Buffer.from([0, 3]),
    ...edges.flatMap(([label], i) => [label, leb(root + i * 6)]),
    ...edges.map(([, node]) => node),
  ]);
  const at = TINY.length;
  const load = grown("long.dylib", Buffer.concat([table, strings, trie]), [
    [6, "symoff", 8, at],
    [6, "stroff", 16, at + 80],
    [6, "strsize", 20, strings.length],
    [5, "dataoff", 8, at + 80 + strings.length],
    [5, "datasize", 12, trie.length],
  ]);
  const said = (name: string): Texts => {
    const [symbols, starts, exports] = [TEXTS.symbols, TEXTS.starts, TEXTS.exports].map((t) => t.replace("_run", name));
    return { ...TEXTS, symbols: symbols!, starts: starts!, exports: exports! };
  };
  const c = await compareFile(factsOf({ ...said(long), load }, "long.dylib"), temp);
  assert.deepEqual([printed(c), c.longNames, tallied(c).longNames], [[], 1, 1]);
  assert.ok(c.notes.includes("1 names are longer than the 4096 bytes reax keeps: the start was compared"));
  // another name with another start is not that name
  const other = printed(await compareFile(factsOf({ ...said(`_y${long}`), load }, "long.dylib"), temp));
  for (const q of ["symbols", "procedures", "exports", "read.symbol name"])
    assert.ok(
      other.some((l) => l.startsWith(`${join(temp, "long.dylib")} arm64 ${q}: `)),
      q,
    );
  // the dylib has no long name and reax's answer is whole: nothing is excused
  const whole = await compared(said(`_run${"x".repeat(5000)}`));
  assert.equal(whole.longNames, 0);
  for (const q of ["symbols", "exports"])
    assert.ok(
      printed(whole).some((l) => l.startsWith(`FILE arm64 ${q}: FALSE COMPLETE: _runxxx`)),
      q,
    );
});
