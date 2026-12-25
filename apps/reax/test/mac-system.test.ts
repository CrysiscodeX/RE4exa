// scripts/mac-survey.ts and the parsers it depends on (test/mac-tools.ts). On every platform: each
// tool's output is read right or refused with its first lines, and the comparison reports a wrong
// answer. On a Mac with REAX_MAC_SYSTEM=1: reax's answers about files Apple's compiler builds here,
// Node, its native addons and a few of the system's programs are those of Apple's tools.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { compareFile, functionsOf, misplaced, QUESTIONS, reaxArchs } from "../scripts/mac-compare.ts";
import { build, evenly, isMachO, macGroups, pick } from "../scripts/mac-files.ts";
import { inTurn, kindOf, Lane, survey, Tally } from "../scripts/mac-survey.ts";
import { change, compared, factsOf, printed, TEXTS, type Texts, TINY, tallied, temp } from "./mac-tiny.ts";
import {
  type Answer,
  askTools,
  findTools,
  got,
  holdsCode,
  parseArchs,
  parseBinds,
  parseExports,
  parseFat,
  parseHeader,
  parseLoad,
  parseSignature,
  parseStarts,
  parseSymbols,
  partsOf,
  startAddresses,
} from "./mac-tools.ts";
// on load it points HOME, USERPROFILE and REAX_HOME of this process at a temporary directory
import { REAX } from "./set-helpers.ts";

test("reax's answers about a small dylib are the tools', for every question", async () => {
  const c = await compared(TEXTS);
  assert.deepEqual(printed(c), []);
  for (const q of QUESTIONS) {
    const n = c.checks.filter((x) => x.question === q).reduce((sum, x) => sum + x.values, 0);
    assert.ok(n > 0, `${q}: nothing was compared`);
  }
  assert.deepEqual([c.notes, c.longNames], [[], 0]);
  // what the survey cannot compare is noted
  const other = await compared(change("load", "cmd LC_DATA_IN_CODE", "cmd LC_NOTE"));
  assert.deepEqual(other.notes, ["the fields reax gives of LC_NOTE are not compared"]);
});

const SYMBOL_7 = `${TEXTS.symbols}0000000000000430 0f 01 0000 00000027 _seventh\n`;
const ENTITLED = "<plist><dict><key>a</key><true/></dict></plist>";
/** A tool's text changed in one place, and the line the survey then prints: reax is wrong each time. */
const WRONG: [what: string, Texts, RegExp][] = [
  ["another file type", change("header", "DYLIB", "BUNDLE"), /^FILE arm64 header: filetype: reax DYLIB, otool BUNDLE$/],
  [
    "a header flag",
    change("header", " WEAK_DEFINES", ""),
    /arm64 header: flags: reax .*WEAK_DEFINES.*, otool (?!.*WEAK_D)/,
  ],
  [
    "another command",
    change("load", "LC_DATA_IN_CODE", "LC_NOTE"),
    /arm64 commands: #14: reax LC_DATA_IN_CODE 16 bytes, otool LC_NOTE/,
  ],
  [
    "a command's field",
    change("load", "minos 12.0", "minos 12.1"),
    /arm64 fields: #11 LC_BUILD_VERSION minos: reax 12, otool 12\.1$/,
  ],
  [
    "one of LC_DYSYMTAB's numbers",
    change("load", "nindirectsyms 4", "nindirectsyms 5"),
    /arm64 fields: #7 LC_DYSYMTAB nindirectsyms: reax 4, otool 5$/,
  ],
  [
    "a time stamp where otool shows none",
    change("load", "   time stamp 0 Thu Jan  1 00:00:00 1970\n      current version 3.2.1", "current version 3.2.1"),
    /arm64 fields: #12 LC_LOAD_DYLIB timestamp: reax 0, otool none$/,
  ],
  [
    "another library",
    change("load", "/opt/from.dylib", "/opt/other.dylib"),
    /arm64 links: FALSE COMPLETE: \/opt\/other\.dylib: reax does not list it/,
  ],
  [
    "the library of a symbol",
    change("load", "/opt/from.dylib", "/opt/other.dylib"),
    /arm64 symbols: _from_lib: reax .*\/opt\/from\.dylib, nm .*\/opt\/other\.dylib$/,
  ],
  [
    "another own name",
    change("load", "@rpath/tiny.dylib", "@rpath/x.dylib"),
    /arm64 links: ownName: reax @rpath\/tiny\.dylib, otool @rpath\/x\.dylib$/,
  ],
  [
    "a segment's place",
    change("load", "fileoff 32768", "fileoff 16384"),
    /arm64 segments: __DATA: reax 0x8000 .*file 32768\+16384 rw-, otool 0x8000 .*file 16384\+16384 rw-$/,
  ],
  [
    "an address's offset",
    change("load", "fileoff 32768", "fileoff 16384"),
    /arm64 read\.address: 0x800\d offset: reax 3277\d, otool 1638\d$/,
  ],
  [
    "a section's address",
    change("load", "      addr 0x0000000000008000", "      addr 0x0000000000008002"),
    /arm64 sections: __DATA,__data: reax 0x8000 4 bytes .*, otool 0x8002 4 bytes/,
  ],
  [
    "another address of a symbol",
    change("symbols", "0000000000000440", "0000000000000444"),
    /arm64 symbols: _run: reax 0x440 function .*, nm 0x444 function/,
  ],
  [
    "a symbol by its name",
    change("symbols", "0000000000000440", "0000000000000444"),
    /arm64 read\.symbol name: _run: reax 0x440 .* offset 1088, nm 0x444 .* offset 1092$/,
  ],
  [
    "a local symbol",
    change("symbols", "0e 01 0000 00000002 _helper", "0f 01 0000 00000002 _helper"),
    /arm64 symbols: _helper: reax 0x420 function local .*, nm 0x420 function global/,
  ],
  [
    "a weak symbol",
    change("symbols", "0f 01 0080", "0f 01 0000"),
    /arm64 symbols: _spare: reax 0x408 function weak .*, nm 0x408 function global/,
  ],
  [
    "a missing symbol",
    { ...change("load", "nsyms 5", "nsyms 6"), symbols: SYMBOL_7 },
    /arm64 symbols: FALSE COMPLETE: _seventh 0x430 function global __TEXT,__text -: reax does not list it, nm does$/,
  ],
  [
    "a missing function",
    change("starts", "0x00000420", "0x00000414  x\n0x00000420"),
    /arm64 procedures: FALSE COMPLETE: 0x414 12 bytes: reax does not list it, dyld_info does$/,
  ],
  [
    "a function's size",
    change("starts", "0x00000420", "0x00000414  x\n0x00000420"),
    /arm64 procedures: 0x408: reax 24 bytes, dyld_info 12 bytes$/,
  ],
  [
    "the function at an address",
    change("starts", "0x00000420", "0x00000414  x\n0x00000420"),
    /arm64 read\.symbol address: 0x41\w procedure: reax 0x408, nm 0x414$/,
  ],
  [
    "a function's name",
    { ...change("symbols", " _run\n", " _walk\n") },
    /arm64 procedures: 0x440: reax names it _run, nm _walk$/,
  ],
  [
    "what a place in a function is called",
    change("symbols", " _run\n", " _walk\n"),
    /arm64 read\.symbol label: 0x440: reax names it _run\+0x0, nm _walk\+0x0$/,
  ],
  [
    "what a place in a function without a name is called",
    change("starts", "0x00000420", "0x00000414  \n0x00000420"),
    /arm64 read\.symbol label: 0x41f: reax names it _spare\+0x17, nm sub_414\+0xb$/,
  ],
  [
    "what a place behind a symbol of data is called",
    change("symbols", " _number\n", " _count\n"),
    /arm64 read\.symbol label: 0x8003: reax names it _number\+0x3, nm _count\+0x3$/,
  ],
  [
    "what a place is called that nothing names",
    change("load", "      addr 0x0000000000008000", "      addr 0x0000000000008002"),
    /arm64 read\.symbol label: 0x8002: reax calls it _number\+0x2, otool puts it in __DATA,__data and that symbol in __DATA, in no section$/,
  ],
  [
    "a cut list of exports",
    change("exports", "_run\n", "_run\n        [re-export] _more (from from)\n"),
    /arm64 exports: FALSE COMPLETE: _more: reax does not list it, dyld_info does$/,
  ],
  [
    "a missing import",
    {
      ...change("load", "nsyms 5", "nsyms 6"),
      symbols: `${TEXTS.symbols}0000000000000000 01 00 0100 0000001e _other\n`,
    },
    /arm64 imports: FALSE COMPLETE: _other: reax does not list it, nm does$/,
  ],
  [
    "the count of imports",
    {
      ...change("load", "nsyms 5", "nsyms 6"),
      symbols: `${TEXTS.symbols}0000000000000000 01 00 0100 0000001e _other\n`,
    },
    /arm64 imports: the list's count: reax 1, nm 2$/,
  ],
  [
    "an import that only the loader's table has",
    { ...TEXTS, binds: `${TEXTS.binds}      0x0002  _other  (from from)\n` },
    /arm64 imports: FALSE COMPLETE: _other: reax does not list it, nm or dyld_info does$/,
  ],
  [
    "a weak bind of a name the file does not have",
    change("binds", "_spare", "_other"),
    /arm64 imports: FALSE COMPLETE: _other: reax does not list it, nm or dyld_info does$/,
  ],
  [
    "the overview's counts",
    { ...change("load", "nsyms 5", "nsyms 6"), symbols: SYMBOL_7 },
    /arm64 overview: defined: reax 4, the tools 5$/,
  ],
  [
    "the signature's hashes",
    change("signature", "hashes=13+0", "hashes=14+2"),
    /arm64 signature: hashes: reax 13\+0, codesign 14\+2$/,
  ],
  [
    "pages that match",
    change("signature", "hashes=13+0", "hashes=14+2"),
    /arm64 signature: pages that match: reax 13, codesign 14$/,
  ],
  [
    "the signature's flags",
    change("signature", "flags=0x20002", "flags=0x30002"),
    /arm64 signature: flags: reax 0x20002, codesign 0x30002$/,
  ],
  [
    "the team",
    change("signature", "TeamIdentifier=not set", "TeamIdentifier=ABCDE12345"),
    /arm64 signature: team: reax none, codesign ABCDE12345$/,
  ],
  [
    "a certificate",
    change("signature", "Signature=adhoc", "Signature size=4442"),
    /arm64 signature: certificate: reax false, codesign true$/,
  ],
  [
    "no signature",
    change("signature", TEXTS.signature, "x: code object is not signed at all"),
    /arm64 signature: signed: reax yes, codesign no$/,
  ],
  ["entitlements", { ...TEXTS, entitlements: ENTITLED }, /arm64 entitlements: reax none, codesign \{"a": true\}$/],
];

test("[-RX-1/mac-system] a wrong answer is reported: another address, name, library, size or flag, and a list that lacks an entry and says it is complete", async (t) => {
  for (const [what, texts, line] of WRONG)
    await t.test(what, async () => {
      const lines = printed(await compared(texts));
      assert.ok(
        lines.some((l) => line.test(l)),
        `${line}\n${lines.join("\n")}`,
      );
    });
  const c = await compared({ ...TEXTS, archs: "arm64 arm64e\n" });
  const lines = printed(c);
  assert.ok(
    lines.some((l) => /slices: FALSE COMPLETE: arm64e at 0: reax does not list it, lipo does$/.test(l)),
    lines[0],
  );
  assert.ok(
    lines.some((l) => /reax inventory\.symbols \{"arch":"arm64e".* answered about aarch64, and the tools/.test(l)),
  );
});

test("a tool that cannot be read is reported with its first lines, and never compared", async () => {
  const c = await compared(change("load", "Load command 3\n", "Load kommando 3\n"));
  const lines = printed(c);
  assert.ok(
    lines.some((l) =>
      /arm64 segments: TOOL FAILED otool: otool -l: load command 4 follows 2\. The output starts:\n/.test(l),
    ),
  );
  assert.ok(
    lines.every((l) => l.includes("TOOL FAILED")),
    lines.join("\n"),
  );
  assert.match(tallied(c).table(), /^segments +0 +0 +0 +0 +1 +0 +0$/m);
  assert.ok(tallied(c).bad > 0, "a failed tool is not a pass");
});

test("what codesign did not print is a failed tool, and what it printed is still compared", async () => {
  const t = change("signature", "Page size=4096\n", "");
  const lines = printed(await compared(change("signature", "hashes=13+0", "hashes=14+0", t)));
  assert.ok(
    lines.some((l) => /signature: TOOL FAILED codesign: no Page size line that can be read\./.test(l)),
    lines.join("\n"),
  );
  assert.ok(lines.some((l) => /signature: hashes: reax 13\+0, codesign 14\+0$/.test(l)));
});

test("without the header no symbol's library and no single address is compared, and none is called wrong", async () => {
  const c = await compared({ ...TEXTS, header: "nothing\n" });
  const symbols = c.checks.find((x) => x.question === "symbols")!;
  assert.deepEqual([symbols.miss, symbols.values, symbols.differences], [undefined, 5, []]);
  // where an address is in the file is not known without the file's type
  for (const q of ["header", ...QUESTIONS.filter((x) => x.startsWith("read."))]) {
    const all = c.checks.filter((x) => x.question === q);
    assert.deepEqual([all.length, all[0]!.values, all[0]!.differences], [1, 0, []], q);
    assert.match(all[0]!.miss ?? "", /no line with the header's fields/);
  }
});

test("files with the same fault share one line of the summary, with an example", () => {
  const tally = new Tally();
  const d = (name: string, at: string) =>
    `${name}: reax ${at} other global - /usr/lib/lib${name}.dylib, nm common, 32 bytes other global - -`;
  for (const [path, difference] of [
    ["/a", d("_x", "0x20")],
    ["/b", d("_y", "0x40")],
  ] as const)
    tally.add({
      path,
      checks: [{ question: "symbols", arch: "arm64", values: 1, differences: [difference] }],
      notes: ["1 of 2"],
    });
  assert.equal(
    tally.summary(),
    `    2  symbols: ...: reax N other global - ..., nm common, N bytes other global - -\n       e.g. /a arm64 symbols: ${d("_x", "0x20")}`,
  );
  assert.deepEqual([...tally.notes], [["N of N", 2]]);
  // a field keeps its name: it is what the files share
  assert.equal(kindOf("fields", "#7 LC_UUID uuid: reax none, otool 12"), "#N LC_UUID uuid: reax none, otool N");
  assert.equal(kindOf("procedures", "0x440: reax names it _run, nm _walk"), "...: reax names it ..., nm ...");
});

// ------------------------------------------------------------------------------------- the parsers

const refuses = (read: () => unknown, why: RegExp) => assert.throws(read, why);

test("the parsers read each tool's output, on a Mac and off it, and refuse what they do not know", () => {
  assert.deepEqual(parseArchs("x86_64 arm64e\n"), ["x86_64", "arm64e"]);
  refuses(() => parseArchs(""), /not one line of architectures\. The output starts:/);
  refuses(() => parseArchs("Non-fat file: ls is architecture: arm64\n"), /Non-fat file: ls/);

  const fat =
    "Fat headers\nfat_magic 0xcafebabe\nnfat_arch 2\narchitecture x86_64\n    offset 16384\n    size 5\n    align 2^14 (16384)\narchitecture arm64e\n    offset 98304\n    size 7\n";
  assert.deepEqual(parseFat(fat), [
    { offset: 16384, size: 5 },
    { offset: 98304, size: 7 },
  ]);
  assert.equal(parseFat("ls:\n"), null);
  refuses(() => parseFat(fat.replace("    offset 98304\n", "")), /1 offsets and 2 sizes for 2 slices/);

  // Apple's otool names the pointer authentication ABI where LLVM's prints a number
  const line = "MH_MAGIC_64    ARM64          E USR00     EXECUTE    19       1816   NOUNDEFS DYLDLINK TWOLEVEL PIE";
  assert.deepEqual(parseHeader(`/bin/ls:\nMach header\n${line}\n`), {
    ...{ cpu: "ARM64 E", filetype: "EXECUTE", ncmds: 19, sizeofcmds: 1816, bits: 64 },
    flags: ["NOUNDEFS", "DYLDLINK", "TWOLEVEL", "PIE"],
  });
  assert.deepEqual(parseHeader("MH_MAGIC  I386  ALL  0x00  OBJECT  4  544  0x00000000").flags, []);
  assert.deepEqual(parseHeader("MH_MAGIC  I386  ALL  0x00  OBJECT  4  544  PIE MH_NO_HEAP_EXECUTION").flags, [
    "PIE",
    "NO_HEAP_EXECUTION",
  ]);
  refuses(() => parseHeader("Mach header\n"), /no line with the header's fields/);
});

test("otool's load commands: unknown ones, versions of tools, letters for protections, and a list that is cut", () => {
  const seg = (prot: string) =>
    `Load command 0\n      cmd LC_SEGMENT_64\n  cmdsize 152\n  segname __TEXT\n   vmaddr 0x0000000100000000\n   vmsize 0x0000000000004000\n  fileoff 0\n filesize 16384\n initprot ${prot}\n   nsects 1\n    flags 0x0\nSection\n  sectname __text\n   segname __TEXT\n      addr 0x0000000100003f50\n      size 0x0000000000000061\n    offset 16208\n     flags 0x80000400\n`;
  const rest = `Load command 1\n      cmd ?(0x00000036) Unknown load command\n  cmdsize 16\nLoad command 2\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform 1\n    minos 15.0\n      sdk n/a\n   ntools 1\n     tool 3\n  version 1115.7.3\nLoad command 3\n          cmd LC_LOAD_DYLIB\n      cmdsize 56\n         name /usr/lib/a b.dylib (offset 24)\n   time stamp 2 Thu Jan  1 00:00:02 1970\n      current version 1292.60.1\ncompatibility version 1.0.0\n`;
  const l = parseLoad(`/bin/ls (architecture arm64e):\n${seg("0x00000005")}${rest}`);
  assert.deepEqual(
    l.commands.map((c) => `${c.cmd} ${c.size}`),
    ["LC_SEGMENT_64 152", "0x36 16", "LC_BUILD_VERSION 32", "LC_LOAD_DYLIB 56"],
  );
  assert.deepEqual(l.segments, [
    { name: "__TEXT", addr: 0x100000000n, size: 16384, offset: 0, fileSize: 16384, prot: 5 },
  ]);
  assert.deepEqual(parseLoad(seg("r-x")).segments[0]!.prot, 5);
  assert.ok(holdsCode(l.sections[0]!));
  assert.deepEqual(l.commands[2]!.tools, [{ tool: "3", version: "1115.7.3" }]);
  assert.equal(l.commands[2]!.fields.get("sdk"), "n/a");
  assert.equal(l.commands[3]!.fields.get("compatibility version"), "1.0.0");
  refuses(() => parseLoad("/bin/ls:\n"), /lists no load command/);
  refuses(() => parseLoad(seg("0x5").replace("   vmaddr 0x0000000100000000\n", "")), /LC_SEGMENT_64 has no vmaddr/);
  refuses(() => parseLoad(seg("five")), /initprot of LC_SEGMENT_64 is not a number/);
  refuses(() => parseLoad(seg("0x5").replace(/Section[\s\S]*/, "")), /0 sections listed, nsects says otherwise/);
  refuses(() => parseLoad("Load command 0\n"), /load command 0 has no name or size/);
});

test("nm, dyld_info and objdump: debugger entries, indirect symbols, names with spaces, re-exports, and lines that are none of these", () => {
  const nm = `\n/tmp/x (for architecture arm64e):\n0000000100003f50 0f 01 0010 00000002 __mh_execute_header\n\n0000000000000000 64 00 0000 00000019 /tmp/main.c\n0000000100003f60 0e 01 0000 00000021 -[Note lengthWith:and:]\n0000000000000042 0b 00 0000 00000031 _alias (indirect for 0000000000000042 _real)\n`;
  assert.deepEqual(
    parseSymbols(nm).map((e) => e.name),
    ["__mh_execute_header", "/tmp/main.c", "-[Note lengthWith:and:]", "_alias"],
  );
  assert.deepEqual(parseSymbols("/tmp/x: no symbols\n"), []);
  assert.deepEqual(parseSymbols("00001fc4 0f 01 0000 00000007 _main\n")[0], {
    value: 0x1fc4n,
    type: 15,
    sect: 1,
    desc: 0,
    name: "_main",
  });
  refuses(() => parseSymbols("0000000100003f50 T _main\n"), /not a symbol: "0000000100003f50 T _main"/);

  assert.deepEqual(
    parseStarts("/bin/ls [arm64e]:\n    -function_starts:\n        0x100003F50  _main\n        0x100003F60  \n"),
    [0x100003f50n, 0x100003f60n],
  );
  assert.deepEqual(parseStarts("/bin/ls:\n0000000100003f50\n00001fc4\n"), [0x100003f50n, 0x1fc4n]);
  assert.deepEqual(parseStarts("x [arm64]:\n    -function_starts:\n        no function starts info\n"), []);
  refuses(() => parseStarts("Usage: dyld_info [-arch <arch>]\n"), /a line without an address: "Usage/);
  // offsets from __TEXT, for a tool that prints those
  assert.deepEqual(startAddresses([0x3f50n], 0x100000000n), [0x100003f50n]);
  assert.deepEqual(startAddresses([0x100003f50n], 0x100000000n), [0x100003f50n]);
  assert.deepEqual(startAddresses([0x408n], 0n), [0x408n]);

  const dyld =
    "x [arm64]:\n    -exports:\n        offset      symbol\n        0x00003F80  _a\n        0x00003F90  _b [weak-def]\n        0x00004000  _c [weak_def, per-thread]\n        0x00004010  _d [resolver=0x00004020]\n        [re-export] _e (from libBase)\n        [re-export] _f (_g from libBase)\n";
  assert.deepEqual(parseExports(dyld), ["_a", "_b", "_c", "_d", "_e", "_f"]);
  assert.deepEqual(parseExports("x:\n\nExports trie:\n0x100003F80  _a\n[re-export] _e (from libBase)\n"), ["_a", "_e"]);
  refuses(() => parseExports("dyld_info: unknown option: -exports\n"), /not an export: "dyld_info: unknown option/);
});

test("what the loader binds is read from dyld_info and from objdump's four tables, and any other line is refused", () => {
  // dyld_info's form from memory: no output of the real tool was at hand
  const dyld =
    "/bin/x [arm64e]:\n    -imports:\n      0x0000  _a  (from libSystem)\n      0x0001  _b+0x10  (from libc++)\n      0x0002  _c [weak-import] (from libSystem)\n      0x0003  _d  (from <this-image>)\n      0x0004  _e  (from flat-namespace)\n      0x0005  _f  (from main-executable)\n      0x0006  _g  (from <weak-def-coalesce>)\n";
  const pairs = (text: string) => parseBinds(text).map((x) => `${x.name} ${x.from}`);
  assert.deepEqual(pairs(dyld), [
    ...["_a libSystem", "_b libc++", "_c libSystem", "_d this-image", "_e flat-namespace", "_f main-executable"],
    "_g weak",
  ]);
  assert.deepEqual(pairs("x [arm64]:\n    -imports:\n"), []);
  const add = (line: string) => () => parseBinds(`${dyld}      ${line}\n`);
  refuses(add("0x0007  _h"), /not an import: " {6}0x0007 {2}_h"/);
  refuses(add("0x0007  _h  (from <unknown-ordinal>)"), /not an import: .*<unknown-ordinal>/);
  refuses(add("no imports today"), /not an import: " {6}no imports today"/);

  // llvm-objdump 18's, of a file with bind opcodes and of one with chained fixups
  const opcodes = `
/tmp/x:

Bind table:
segment  section            address    type       addend dylib            symbol
__DATA_CONST __got              0x100002000 pointer         0 libSystem        dyld_stub_binder
__DATA   __data             0x100002018 pointer       -24 libSystem        _big
__DATA   __data             0x100003028 pointer         0 libSystem        _getentropy (weak_import)
__DATA   __data             0x100003030 pointer         0 flat-namespace   _reax_host

Lazy bind table:
segment  section            address     dylib            symbol
__DATA   __la_symbol_ptr    0x100003000 libSystem        _printf

Weak bind table:
segment  section            address     type       addend   symbol
                                        strong              _over
__DATA   __data             0x100003040 pointer         0   _reax_spare
`;
  assert.deepEqual(pairs(opcodes), [
    ...["dyld_stub_binder libSystem", "_big libSystem", "_getentropy libSystem", "_reax_host flat-namespace"],
    ...["_printf libSystem", "_reax_spare weak"],
  ]);
  const empty = opcodes
    .split("\n")
    .filter((l) => !/0x|strong/.test(l))
    .join("\n");
  const imports = `chained fixups header (LC_DYLD_CHAINED_FIXUPS)
  fixups_version = 0
  imports_count  = 2
dyld chained import[0]
  lib_ordinal = 1 (from)
  weak_import = 0
  name_offset = 0 (_from_lib)
dyld chained import[1]
  lib_ordinal = -3 (weak)
  weak_import = 0
  name_offset = 10 (_spare)
`;
  assert.deepEqual(pairs(empty.replace("Bind table:", `${imports}\nBind table:`)), ["_from_lib from", "_spare weak"]);
  assert.deepEqual(pairs(empty), []);
  refuses(() => parseBinds(imports.replace("= 2", "= 3")), /2 chained imports of 3\. The output starts:/);
  refuses(() => parseBinds(imports.replace("  lib_ordinal = 1 (from)\n", "")), /an import without a library/);
  const addend64 = imports.replace("dyld", "  imports_format = 3 (DYLD_CHAINED_IMPORT_ADDEND64)\ndyld");
  refuses(() => parseBinds(addend64), /it misreads import format 3/);
  refuses(
    () => parseBinds(opcodes.replace("pointer         0 libSystem", "???")),
    /unexpected line "__DATA_CONST __got/,
  );
  refuses(() => parseBinds("dyld_info: unknown option: -imports\n"), /unexpected line "dyld_info: unknown option/);
  refuses(() => parseBinds("/tmp/x:\n"), /no table/);
});

test("codesign: a signature by Apple, an unsigned file, unknown lines, and a missing line", () => {
  const apple = `Executable=/bin/ls\nIdentifier=com.apple.ls\nFormat=Mach-O universal (x86_64 arm64e)\nCodeDirectory v=20400 size=731 flags=0x10000(runtime) hashes=18+2 location=embedded\nPlatform identifier=15\nHash type=sha256 size=32\nSomething new=1\nLaunch Constraints:\n\tNone\nCDHash=ab\nSignature size=4442\nAuthority=Software Signing\nRuntime Version=14.0.0\nPage size=4096\nTeamIdentifier=not set\n`;
  assert.deepEqual(parseSignature(apple), {
    ...{ identifier: "com.apple.ls", format: "Mach-O universal (x86_64 arm64e)", version: "20400", flags: 0x10000 },
    ...{ codeSlots: 18, specialSlots: 2, hashType: "sha256", hashSize: 32, pageSize: 4096, team: null },
    ...{ cms: 4442, cdhash: "ab", runtime: "14.0.0", missing: [] },
  });
  assert.equal(parseSignature("/tmp/x: code object is not signed at all\n"), null);
  refuses(() => parseSignature(apple.replace(/^CodeDirectory.*\n/m, "")), /no CodeDirectory line.*\n.*Executable=/);
  // another line that is missing is said, and the rest is still used
  for (const label of ["Identifier", "Format", "Hash type", "Page size", "TeamIdentifier", "Signature size"]) {
    const s = parseSignature(apple.replace(new RegExp(`^${label}.*\n`, "m"), ""))!;
    assert.equal(s.missing.length, 1, label);
    assert.match(
      s.missing[0]!,
      new RegExp(`no ${label.replace(" size", "").replace("Page", "Page size")} line.*\\n.*Executable=`),
    );
    assert.equal(s.codeSlots, 18);
  }
});

test("an answer that otool contradicts, or that is about another slice, is not used", () => {
  const miss = (t: Texts, k: "header" | "load" | "symbols" | "starts" | "exports" | "binds") => {
    const f = factsOf(t);
    assert.ok(got(f.slices));
    const a: Answer<unknown> = f.slices.value[0]![k];
    assert.ok(!got(a), `${k} was used`);
    return a.miss;
  };
  assert.equal(
    miss(change("header", "ARM64        ALL", "X86_64        ALL"), "header"),
    "asked for arm64, it shows X86_64 ALL",
  );
  assert.equal(
    miss(change("header", "ARM64        ALL", "ARM64          E"), "header"),
    "asked for arm64, it shows ARM64 E",
  );
  assert.match(
    miss(change("header", "  968 ", "  984 "), "load"),
    /^16 load commands of 968 bytes, the header says 16 of 984$/,
  );
  assert.match(
    miss(change("symbols", "0000000000000440 0f 01 0000 00000011 _run\n", ""), "symbols"),
    /^4 symbols listed, LC_SYMTAB has 5$/,
  );
  assert.match(
    miss({ ...TEXTS, starts: "0x1\n".repeat(9) }, "starts"),
    /^9 function starts listed, LC_FUNCTION_STARTS has 8 bytes$/,
  );
  const noTrie = change("load", "LC_DYLD_EXPORTS_TRIE", "LC_NOTE");
  assert.match(miss(noTrie, "exports"), /^3 exports listed, but there is no exports trie$/);
  const noFixups = change("load", "LC_DYLD_CHAINED_FIXUPS", "LC_NOTE");
  assert.match(miss(noFixups, "binds"), /^2 imports listed, but there is no table of them$/);
  // a file without a table binds nothing, whatever the tool that was asked for it says
  const unbound = factsOf({ ...noFixups, binds: "no such option\n" });
  assert.ok(got(unbound.slices) && got(unbound.slices.value[0]!.binds));
  assert.deepEqual(unbound.slices.value[0]!.binds, { by: "otool", value: [] });
  // an empty table has no starts, whatever a tool makes of the bytes after it
  const empty = factsOf(change("load", "dataoff 49312\n datasize 8", "dataoff 49312\n datasize 0"));
  assert.ok(got(empty.slices) && got(empty.slices.value[0]!.starts));
  assert.deepEqual(empty.slices.value[0]!.starts.value, []);
});

test("one call's output about several files is divided at the files' names", () => {
  const files = ["/a/x", "/a/x y", "/a/z"];
  const text = "/a/x:\none\n\n/a/x y (for architecture arm64):\ntwo:\n/a/z [arm64e]:\nthree\n";
  assert.deepEqual(
    [...partsOf(text, files)],
    [
      ["/a/x", "one\n"],
      ["/a/x y", "two:"],
      ["/a/z", "three\n"],
    ],
  );
  // a file without its line is not in the result: the survey then asks about each file alone
  assert.equal(partsOf("/a/x:\none\ntwo\n", files).size, 1);
});

test("functions are the starts and the symbols in code; without starts their sizes are not known", () => {
  const l = parseLoad(TEXTS.load);
  const entries = parseSymbols(
    `${TEXTS.symbols}0000000000000430 0e 01 0000 00000027 _only_a_symbol\n0000000000000000 0f 01 0010 00000027 __mh_dylib_header\n`,
  );
  const f = functionsOf(l, entries, [0x408n, 0x420n, 0x440n, 0x448n]);
  assert.deepEqual(
    f.list.map((x) => [Number(x.addr), Number(x.size), [...x.names].join()]),
    [
      [0x408, 24, "_spare"],
      [0x420, 16, "_helper"],
      [0x430, 16, "_only_a_symbol"],
      [0x440, 8, "_run"],
      [0x448, Number(l.sections[0]!.addr) + l.sections[0]!.size - 0x448, ""],
    ],
  );
  assert.ok(functionsOf(l, entries, []).list.every((x) => x.size === null));
  assert.deepEqual(reaxArchs(["arm64", "arm64e", "x86_64h", "i386", "armv7", "armv7s", "arm64_32", "arm64v8"]), [
    "aarch64",
    "arm64e",
    "x86_64h",
    "x86",
    "arm",
    "arm#2",
    "arm64_32",
    "aarch64#2",
  ]);
});

test("an address is not named after a symbol of another section, or from outside every segment", () => {
  const l = parseLoad(TEXTS.load);
  assert.equal(misplaced(l, 0x444n, 0x440n), null, "inside the same section");
  assert.equal(misplaced(l, 0x10n, 0x0n), null, "the Mach header, before the sections");
  assert.equal(misplaced(l, 0x470n, 0x440n), "otool puts it in __TEXT,__stubs and that symbol in __TEXT,__text");
  assert.equal(
    misplaced(l, 0x8005n, 0x8000n),
    "otool puts it in __DATA, in no section and that symbol in __DATA,__data",
  );
  assert.equal(
    misplaced(l, 0xfffffffffffffff0n, 0x8000n),
    "otool puts it in no segment and that symbol in __DATA,__data",
  );
});

// -------------------------------------------------------------------------------- the survey around it

test("a file reax refuses, a crash and a hang are differences, and the next file is still asked about", async () => {
  const file = factsOf(TEXTS);
  const refused = await compareFile({ ...file, path: join(temp, "gone.dylib") }, temp);
  assert.ok(
    printed(refused).some((l) => /refused or slow: reax inventory\.macho failed: /.test(l)),
    printed(refused).join("\n"),
  );

  const script = (body: string, first = 'p.postMessage({asked:"inventory.x"})') =>
    new URL(
      `data:text/javascript,import{parentPort as p}from"node:worker_threads";p.on("message",()=>{${first};${body}})`,
    );
  // the short waits are for those that never answer; the others end by themselves
  const cases = [
    [
      script('throw new Error("boom")'),
      30_000,
      /^FILE - refused or slow: reax inventory\.x: crashed: boom, the tools read the file$/,
    ],
    [script("process.exit(3)"), 30_000, /reax inventory\.x: the thread ended with 3, /],
    [script("for(;;){}"), 3000, /reax inventory\.x: no answer in 3 s, /],
    [script("", ""), 500, /reax nothing yet: no answer in 0\.5 s, /],
  ] as const;
  for (const [url, ms, line] of cases) {
    const lane = new Lane(temp, url, ms);
    try {
      for (const _ of [1, 2]) assert.match(printed(await lane.compare(file)).join("\n"), line);
    } finally {
      await lane.close();
    }
  }
  // a fault of the comparison itself is not blamed on reax
  const own = new Lane(temp, script('p.postMessage({failed:"x is not a function"})'), 30_000);
  try {
    assert.match(
      printed(await own.compare(file)).join("\n"),
      /TOOL FAILED the survey's own comparison failed: x is not/,
    );
  } finally {
    await own.close();
  }
  // each answer has the whole time: together they may take longer
  const patient = new Lane(
    temp,
    script(
      'let n=0;const t=setInterval(()=>{p.postMessage(++n<5?{asked:"a"}:{done:{path:"x",checks:[],notes:[]}});if(n>4)clearInterval(t)},700)',
    ),
    3000,
  );
  try {
    assert.deepEqual(await patient.compare(file), { path: "x", checks: [], notes: [] });
  } finally {
    await patient.close();
  }
  const lane = new Lane(temp);
  try {
    assert.deepEqual(await lane.compare(file), await compareFile(file, temp), "a worker gives compareFile's answer");
  } finally {
    await lane.close();
  }
});

test("[-RX-1/mac-system] a crash is put down to the question asked last, also when the news of it overtakes that question", async (t) => {
  // Node hands over a thread's messages and its error from two ports, so the error can come before a message that
  // was sent first; both come before "exit". Here the error always does: what came before it waits for it.
  const emit = Worker.prototype.emit as (this: Worker, name: string, ...args: unknown[]) => boolean;
  const waiting: unknown[][] = [];
  const failed = new Set<Worker>();
  const order: string[] = [];
  t.mock.method(Worker.prototype, "emit", function (this: Worker, name: string, ...args: unknown[]) {
    if (name === "message" && !failed.has(this)) return waiting.push(args) > 0;
    if (["error", "message", "exit"].includes(name)) order.push(name);
    const heard = emit.call(this, name, ...args);
    if (name === "error") {
      failed.add(this);
      for (const m of waiting.splice(0)) Worker.prototype.emit.call(this, "message", ...m);
    }
    return heard;
  });
  const script =
    'import{parentPort as p}from"node:worker_threads";p.on("message",()=>{p.postMessage({asked:"inventory.x"});throw new Error("boom")})';
  const lane = new Lane(temp, new URL(`data:text/javascript,${script}`), 30_000);
  try {
    for (const _ of [1, 2]) {
      const c = printed(await lane.compare(factsOf(TEXTS))).join("\n");
      assert.match(c, /reax inventory\.x: crashed: boom, the tools read the file$/);
    }
    assert.deepEqual(order, ["error", "message", "exit", "error", "message", "exit"]);
  } finally {
    await lane.close();
  }
});

test("the time the survey is given ends it, and the files it did not reach are counted", async () => {
  const none = {
    lipo: null,
    otool: null,
    nm: null,
    objdump: null,
    dyldInfo: null,
    codesign: null,
    developer: null,
    env: {},
  };
  const file = join(temp, "tiny.dylib");
  const r = await survey(none, [file], { minutes: 0, workspace: temp });
  assert.deepEqual([r.compared, r.notReached], [0, [file]]);
  const all = await survey(none, [file], { minutes: 1, workspace: temp });
  assert.deepEqual([all.compared, all.notReached, all.tally.bad], [1, [], 0]);
  assert.match(
    all.tally.table(),
    /^slices +0 +0 +0 +0 +0 +0 +1$/m,
    "without tools nothing was compared, and the table says so",
  );
  // when the time ends while the tools are asked, their answers are not compared any more
  const late = {
    ...none,
    get lipo(): null {
      for (const end = Date.now() + 60; Date.now() < end; );
      return null;
    },
  };
  const ended = await survey(late, [file], { minutes: 30 / 60_000, workspace: temp });
  assert.deepEqual([ended.compared, ended.notReached], [0, [file]]);
  // a fault of the survey's own questions is a failed tool, and does not end the survey
  const broken = {
    ...none,
    get lipo(): string {
      throw new Error("a fault");
    },
  };
  const lines: string[] = [];
  const own = await survey(broken, [file], { minutes: 1, workspace: temp, print: (l) => lines.push(l) });
  assert.deepEqual([own.compared, own.tally.bad], [1, 1]);
  assert.match(lines.join("\n"), /slices: TOOL FAILED the survey: its questions failed: Error: a fault/);
});

test("tools are asked about several files at once, or one by one, and a second tool when the first one fails", {
  skip: process.platform === "win32" ? "the stand-ins for the tools are shell scripts" : false,
}, async () => {
  const dir = mkdtempSync(join(temp, "stand-ins-"));
  const files = [join(temp, "tiny.dylib"), join(dir, "copy.dylib")];
  cpSync(files[0]!, files[1]!);
  const kept = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return `cat '${join(dir, name)}'`;
  };
  const tool = (name: string, ...body: string[]) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body.join("\n")}\n`, { mode: 0o755 });
    return join(dir, name);
  };
  const [load, symbols] = [kept("load.txt", TEXTS.load), kept("symbols.txt", TEXTS.symbols)];
  const calls: string[] = [];
  const tools = {
    lipo: tool("lipo", kept("archs.txt", TEXTS.archs)),
    // its headers name each file; its load commands name only the first of several
    otool: tool(
      "otool",
      'if [ "$3" = -l ]; then',
      '[ "$#" -gt 4 ] && echo "$4:"',
      load,
      "exit; fi",
      "shift 3",
      `for f; do echo "$f:"; ${kept("header.txt", TEXTS.header)}; done`,
    ),
    // an nm that does not know the option
    nm: tool("nm", 'case "$*" in *--no-dyldinfo*) echo "unknown option" >&2; exit 1;; esac', symbols),
    // a format the parser does not know, and a tool that fails
    dyldInfo: tool(
      "dyld_info",
      'case "$*" in *-exports*) echo "no exports today"; exit 3;; esac',
      "echo starts at 1032",
    ),
    objdump: tool(
      "objdump",
      'case "$*" in *--exports-trie*) echo "no trie" >&2; exit 4;; esac',
      "echo 00000408",
      "echo 00000420",
      "echo 00000440",
    ),
    codesign: tool(
      "codesign",
      'case "$*" in *--entitlements*) exit;; esac',
      `${kept("signature.txt", TEXTS.signature)} >&2`,
    ),
    developer: null,
    env: { PATH: process.env.PATH, TMPDIR: dir },
    trace: (argv: readonly string[]) => calls.push(argv.map((a) => a.split("/").at(-1)).join(" ")),
  };
  const facts = await askTools(tools, files);
  assert.deepEqual(
    facts.map((x) => x.path),
    files,
  );
  const asked = (what: RegExp) => calls.filter((c) => what.test(c)).sort();
  assert.deepEqual(asked(/^otool .*-hv/), ["otool -arch arm64 -hv tiny.dylib copy.dylib"]);
  assert.deepEqual(asked(/^otool .*-l/), [
    "otool -arch arm64 -l copy.dylib",
    "otool -arch arm64 -l tiny.dylib",
    "otool -arch arm64 -l tiny.dylib copy.dylib",
  ]);
  for (const x of facts) {
    assert.ok(got(x.slices));
    const [s] = x.slices.value;
    assert.ok(s && got(s.header) && got(s.load) && got(s.symbols) && got(s.starts) && got(s.signature));
    assert.deepEqual([s.header.before, s.load.before, s.symbols.value.length], [undefined, undefined, 5]);
    assert.match(s.symbols.before!, /^nm .*--no-dyldinfo: exit 1\. The output starts:\n {4}\| unknown option/);
    assert.match(s.starts.before!, /^dyld_info .*a line without an address: "starts at 1032"/);
    assert.ok(!got(s.exports), "both failed");
    assert.match(s.exports.miss, /exit 3[\s\S]*no exports today[\s\S]*exit 4[\s\S]*no trie/);
    assert.match(s.exports.by, /^dyld_info .*, objdump /);
  }
  const lines: string[] = [];
  const tally = new Tally((l) => lines.push(l));
  tally.add(await compareFile(facts[0]!, temp));
  const said = lines.join("\n");
  assert.match(
    said,
    /arm64 procedures: SECOND TOOL objdump .* answered instead of dyld_info .*a line without an address/,
  );
  assert.match(said, /arm64 exports: TOOL FAILED dyld_info /);
  assert.match(tally.table(), /^procedures +1 +\d+ +1 +0 +0 +1 +0$/m, "compared, equal, and by the second tool");
  assert.match(tally.table(), /^exports +0 +0 +0 +0 +1 +0 +0$/m);
});

test("a list that takes too long is compared as far as it was read, and a note says how far", async () => {
  const asked: string[] = [];
  const ask = (t: Texts, listMs: number, slowMs = 60_000) =>
    compareFile(factsOf(t), temp, (what) => asked.push(what), { page: 2, listMs, lookupsMs: 0, slowMs });
  const part = await ask(TEXTS, 0);
  assert.deepEqual(printed(part), []);
  assert.ok(part.notes.includes("only the first 2 of 5 symbols were compared: the time was up"), part.notes.join("\n"));
  assert.ok(part.notes.includes("only the first 2 of 3 procedures were compared: the time was up"));
  assert.equal(part.checks.find((x) => x.question === "symbols")!.values, 2);
  // the number of all of them is still the tool's
  const more = await ask({ ...change("load", "nsyms 5", "nsyms 6"), symbols: SYMBOL_7 }, 0);
  assert.ok(printed(more).some((l) => /arm64 symbols: how many: reax 5, the tools 6$/.test(l)));
  // with time enough, every page is read; the lookups stop after three of each kind
  const all = await ask(TEXTS, 60_000);
  assert.deepEqual([printed(all), all.notes.filter((n) => /only the first/.test(n))], [[], []]);
  assert.equal(all.checks.find((x) => x.question === "symbols")!.values, 5);
  assert.equal(all.checks.find((x) => x.question === "read.symbol name")!.values, 3);
  assert.equal(all.checks.find((x) => x.question === "read.symbol address")!.values, 3);
  // a cut list is never called falsely complete, whatever its rows
  const cut = await ask({ ...TEXTS, symbols: TEXTS.symbols.split("\n").reverse().join("\n").trimStart() }, 0);
  assert.ok(
    printed(cut).length > 0 && !printed(cut).some((l) => l.includes("FALSE COMPLETE")),
    printed(cut).join("\n"),
  );
  // an answer over the time limit is a difference
  const slow = await ask(TEXTS, 60_000, -1);
  assert.match(printed(slow).join("\n"), /refused or slow: reax inventory\.macho took \d+\.\d s, the limit is /);
});

test("files are picked by their magic number, equal ones once and links not at all, as an even sample", {
  skip: process.platform === "win32" ? "the groups are a Mac's folders" : false,
}, () => {
  const dir = join(temp, "pick");
  for (const d of ["a", "b/One.app/Contents/MacOS", "deep/down/below"]) mkdirSync(join(dir, d), { recursive: true });
  const put = (name: string, bytes: Uint8Array) => writeFileSync(join(dir, name), bytes);
  const other = (n: number) => {
    const b = Buffer.from(TINY);
    b.writeUInt8(n, 60_000 % b.length);
    return b;
  };
  put("a/first", TINY);
  put("a/copy", TINY);
  put("a/second", other(1));
  put("a/script", Buffer.from("#!/bin/sh\necho this is not a program at all\n"));
  // a Java class file starts with the magic number of a universal file
  put("a/Main.class", Buffer.concat([Buffer.from("cafebabe00000041", "hex"), Buffer.alloc(64)]));
  put("b/One.app/Contents/MacOS/One", other(2));
  put("deep/down/x.dylib", other(3));
  put("deep/down/below/y.dylib", other(4));
  symlinkSync(join(dir, "b/One.app/Contents/MacOS/One"), join(dir, "a/link"));
  const names = (p: { files: string[] }) => p.files.map((f) => f.slice(dir.length + 1));

  const a = pick({ name: "g", places: [{ dir: join(dir, "a") }] }, 10);
  assert.deepEqual([names(a), a.found, a.passed], [["a/copy", "a/second"], 2, { "copy of a file listed already": 1 }]);
  const small = pick({ name: "g", places: [{ dir: join(dir, "a") }] }, 10, 1);
  assert.deepEqual([small.files, small.passed], [[], { [`file over ${1 / 1024 / 1024} MB`]: 3 }]);
  const linked = pick({ name: "g", places: [{ dir: join(dir, "a"), links: true }] }, 10);
  assert.ok(names(linked).includes("b/One.app/Contents/MacOS/One"));
  const apps = pick({ name: "g", places: [{ dir: join(dir, "b", "*.app", "Contents", "MacOS") }] }, 10);
  assert.deepEqual(names(apps), ["b/One.app/Contents/MacOS/One"]);
  const deep = (depth: number) =>
    names(pick({ name: "g", places: [{ dir: join(dir, "deep"), depth, only: /\.dylib$/ }] }, 10));
  assert.deepEqual(
    [deep(0), deep(1), deep(2)],
    [[], ["deep/down/x.dylib"], ["deep/down/below/y.dylib", "deep/down/x.dylib"]],
  );
  const gone = pick({ name: "g", places: [{ dir: join(dir, "gone") }] }, 10);
  assert.deepEqual(gone.passed, { "folder that cannot be read": 1 });
  assert.deepEqual(evenly([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4), [0, 2, 5, 7]);
  assert.deepEqual(inTurn([["a", "b", "c"], ["d"], ["e", "a"]]), ["a", "d", "e", "b", "c"]);
  for (const f of ["hello-universal-macos-s", "hello-x86_64-macos-s"])
    assert.ok(isMachO(join(REAX, "fixtures", "bin", f)));
  assert.equal(isMachO(join(REAX, "fixtures", "bin", "lib-x86_64-windows-gnu-s.dll")), false);
  cpSync(join(dir, "a/script"), join(dir, "a/short"));
  writeFileSync(join(dir, "a/short"), "\xcf\xfa");
  assert.equal(isMachO(join(dir, "a/short")), false);
  assert.deepEqual(
    macGroups({ developer: null }, "/nm").find((g) => g.name === "developer")!.places,
    [],
    "no developer tools, none of their folders",
  );
});

/** Programs of the system with different features. scripts/mac-survey.ts asks about many more. */
const SYSTEM = [
  "/bin/ls",
  "/usr/lib/dyld",
  "/usr/lib/system/libsystem_kernel.dylib",
  "/usr/lib/libobjc-trampolines.dylib",
  "/usr/lib/libffi-trampolines.dylib",
  "/usr/libexec/nsurlsessiond",
  "/usr/bin/ssh",
  "/System/Applications/Books.app/Contents/MacOS/Books",
];

test("[+RX-1/mac-system] reax's answers about files built here, Node, its native addons and some of the system's programs are those of Apple's tools", {
  skip:
    process.platform !== "darwin"
      ? "it compares with a Mac's own tools"
      : process.env.REAX_MAC_SYSTEM !== "1"
        ? "set REAX_MAC_SYSTEM=1; it is given 240 seconds"
        : false,
  // it took 57 s on a Mac with nothing else running. This limit replaces --test-timeout, which Node 24 applies to
  // each test without its own and not to the whole file
  timeout: 240_000,
}, async (t) => {
  const start = performance.now();
  const seconds = () => Math.round((performance.now() - start) / 1000);
  const work = mkdtempSync(join(realpathSync(tmpdir()), "reax-mac-system-"));
  try {
    const tools = await findTools(work);
    for (const k of ["developer", "lipo", "otool", "nm", "objdump", "codesign"] as const)
      assert.ok(tools[k], `no ${k}`);
    const built = await build(tools, work);
    assert.deepEqual(built.failed, []);
    const groups = macGroups(tools, resolve(REAX, "..", "..", "node_modules")).filter((g) => g.name === "node");
    const node = groups.flatMap((g) => pick(g, Number.POSITIVE_INFINITY).files);
    assert.ok(node.includes(realpathSync(process.execPath)) && node.some((f) => f.endsWith(".node")), node.join("\n"));
    const system = SYSTEM.filter((f) => existsSync(f));
    assert.ok(system.length >= 4, `only ${system.join(", ")}`);
    const files = inTurn([node, system, built.files]);
    const before = seconds();
    const r = await survey(tools, files, { minutes: 3, print: (l) => t.diagnostic(l) });
    t.diagnostic(`it took ${seconds()} s, ${before} s of them before the survey`);
    t.diagnostic(`${built.files.length} built, ${node.length} of Node, ${system.length} of the system`);
    t.diagnostic(`${r.compared} files compared\n${r.tally.table()}`);
    const notes = [...r.tally.notes].sort((a, b) => b[1] - a[1]).map(([n, count]) => `  ${count}  ${n}`);
    t.diagnostic(["not differences, and in how many files:", ...notes].join("\n"));
    assert.equal(r.tally.bad, 0, `in how many files\n${r.tally.summary()}`);
    assert.deepEqual([r.notReached, r.compared], [[], files.length]);
    for (const [q, row] of r.tally.rows) assert.ok(row.files.size > 0 && row.none.size === 0, `${q} was not compared`);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
