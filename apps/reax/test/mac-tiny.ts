// A small dylib and what a Mac's tools say of it, for the tests of the comparison that
// scripts/mac-survey.ts makes: a text changed in one place is a wrong answer it has to report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { gunzipSync } from "node:zlib";
import { type Compared, compareFile } from "../scripts/mac-compare.ts";
import { Tally } from "../scripts/mac-survey.ts";
import {
  answer,
  crossCheck,
  type FileFacts,
  got,
  parseArchs,
  parseBinds,
  parseExports,
  parseHeader,
  parseLoad,
  parseSignature,
  parseStarts,
  parseSymbols,
  slicesAt,
} from "./mac-tools.ts";
// on load it points HOME, USERPROFILE and REAX_HOME of this process at a temporary directory
import "./set-helpers.ts";

export const temp = mkdtempSync(join(realpathSync(tmpdir()), "reax-mac-"));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

// ------------------------------------------------------------------- a small dylib and what tools say

/** An arm64 dylib made by clang 18 and ld64.lld 18, gzipped. It links /opt/from.dylib for from_lib:
 *    extern int from_lib(int);
 *    int number = 5;
 *    __attribute__((noinline)) static int helper(int x) { return from_lib(x) + number; }
 *    __attribute__((weak, noinline)) int spare(int x) { return helper(x) * 3; }
 *    int run(int x) { return helper(x) + spare(x); } */
export const TINY = gunzipSync(
  Buffer.from(
    `
H4sIAAAAAAACA+3bbWgcRRzH8dndSzhMWi+x1KtVc0UNjUgTtfGFvvBiU2hJmiuaQBDLciEXc3rJnZcL9ZLYroVCGoO1Iirqi4iFXqqilav4Rn
MR1FLwIaAWVKqiBcWnF80LrZxxdnfS21yTIkjFF98PDLP/2cnMb+fmbT4+98tf1UJoQqqULSDbCUOI/VaNPSTWyfaDbKbZubW7U1wovHxdoZqu
hk0zE3s4U5pWvp7f5/b9nlr3rusTlrc0zaHMcM/Qiuul1HpBT+1dT65v2XW1qu3vfNZZp7Wls8XcEum4p3PJ963QG6pp6uxM8/5kZknO5dcLeM
7L8MyvLDvOpbk8L6yyPNbKudwcvdFMtDzXhev5PLUuVmbn2uas0769o21r6/bFsy+43U5j+VrzZLJtljsF1LyU7G5VdUrWTer+2L9hruDeJ/+s
EBtlX2WvKZauaaj82kVy/17wfKPH1XLfkLoP4UQy2htLm6loZvE6ilXCzRMsv+5pe1ZjJj6Y3dSbTcR71Ph6Nbe9vfX5rq6bW188++fXkVOvPX
eLHAudz2jvttp5tjMZWq0zstGzj6Ybzik0JlOZxr50ckDtUq/u0JT8Hr/sG1SdU+d9jaqb5HmFLvZDKsXRmemiIQ7JHE/JMFXF0dlcwTA/Xxyv
leN1IeOz8dNGUAY+/34+8s50cVSbLm4Rh84a4uj8wsIz87L/xrjiqN9eS6yRc1um5yPvOvPlGT4R0MN/CL3Ofa50nwUAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAJWCp/5m2OAsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP57FRwBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/CyHZdsrWLZsum+Z551N9
sOxvnDosZ4dLY5pqxTVCmH3p5ICZiPcIcygVTcdKk0xRIYzB4YGeWFqsd99tSA8PinqfsCxdGL5xvzBEwe9OH/cH7XhOrtVy8ZAKdJlsl2uW8K
u6xqllHFWvtWv72XLra91smve7NE8fEmZ/LJGSmVRe085kqpylrzl3urog04Q8x+QchRyXEXW/0H12WDtuvzpS2yohZptCuqj+Z79I6VAz8cHs
pt6svbXjyLG2qdzLNxy/vfa7Y7uG8nUNJ/bGn+6v//DO5pcO1n/1woZX977yRnfy/R/7Cr5Tc3MP6pHuioWx/NjI/i/efmzbgZuO/Nv30bvzex
74dOKkb/Kuw/tEfGxmKjGRPVmTuO/Xts37smtzl3r/0O5vj49cNXt9suneR3JPvrljx2Tg9XzVlRMfdZ35/oN1781c6v1vfPSnL0d2zyXP5A/2
/3xgT0dNW/GTXQ3XPX7HZPNtDzX/9tbfwR9DnlDDAAA=
`,
    "base64",
  ),
);

/** What LLVM 18's tools print for it (lines the parsers do not read are left out of `load`), and what
 * dyld_info and codesign print for such a file, with the numbers of its own CodeDirectory. */
export const TEXTS = {
  archs: "arm64 \n",
  header: `Mach header
      magic cputype cpusubtype  caps    filetype ncmds sizeofcmds      flags
MH_MAGIC_64   ARM64        ALL  0x00       DYLIB    16        968   NOUNDEFS DYLDLINK TWOLEVEL WEAK_DEFINES BINDS_TO_WEAK NO_REEXPORTED_DYLIBS
`,
  load: `Load command 0
      cmd LC_SEGMENT_64
  cmdsize 232
  segname __TEXT
   vmaddr 0x0000000000000000
   vmsize 0x0000000000004000
  fileoff 0
 filesize 16384
 initprot 0x00000005
   nsects 2
    flags 0x0
Section
  sectname __text
   segname __TEXT
      addr 0x0000000000000408
      size 0x0000000000000068
    offset 1032
     flags 0x80000400
Section
  sectname __stubs
   segname __TEXT
      addr 0x0000000000000470
      size 0x0000000000000018
    offset 1136
     flags 0x80000408
Load command 1
      cmd LC_SEGMENT_64
  cmdsize 152
  segname __DATA_CONST
   vmaddr 0x0000000000004000
   vmsize 0x0000000000004000
  fileoff 16384
 filesize 16384
 initprot 0x00000003
   nsects 1
    flags 0x10
Section
  sectname __got
   segname __DATA_CONST
      addr 0x0000000000004000
      size 0x0000000000000010
    offset 16384
     flags 0x00000006
Load command 2
      cmd LC_SEGMENT_64
  cmdsize 152
  segname __DATA
   vmaddr 0x0000000000008000
   vmsize 0x0000000000004000
  fileoff 32768
 filesize 16384
 initprot 0x00000003
   nsects 1
    flags 0x0
Section
  sectname __data
   segname __DATA
      addr 0x0000000000008000
      size 0x0000000000000004
    offset 32768
     flags 0x00000000
Load command 3
      cmd LC_SEGMENT_64
  cmdsize 72
  segname __LINKEDIT
   vmaddr 0x000000000000c000
   vmsize 0x0000000000000350
  fileoff 49152
 filesize 848
 initprot 0x00000001
   nsects 0
    flags 0x0
Load command 4
      cmd LC_DYLD_CHAINED_FIXUPS
  cmdsize 16
  dataoff 49152
 datasize 112
Load command 5
      cmd LC_DYLD_EXPORTS_TRIE
  cmdsize 16
  dataoff 49264
 datasize 48
Load command 6
     cmd LC_SYMTAB
 cmdsize 24
  symoff 49320
   nsyms 5
  stroff 49416
 strsize 40
Load command 7
            cmd LC_DYSYMTAB
        cmdsize 80
      ilocalsym 0
      nlocalsym 1
     iextdefsym 1
     nextdefsym 3
      iundefsym 4
      nundefsym 1
         tocoff 0
           ntoc 0
      modtaboff 0
        nmodtab 0
   extrefsymoff 0
    nextrefsyms 0
 indirectsymoff 49400
  nindirectsyms 4
      extreloff 0
        nextrel 0
      locreloff 0
        nlocrel 0
Load command 8
          cmd LC_RPATH
      cmdsize 32
         path @loader_path (offset 12)
Load command 9
          cmd LC_ID_DYLIB
      cmdsize 48
         name @rpath/tiny.dylib (offset 24)
   time stamp 0 Thu Jan  1 00:00:00 1970
      current version 0.0.0
compatibility version 0.0.0
Load command 10
     cmd LC_UUID
 cmdsize 24
    uuid 4C4C449B-5555-3144-A1F3-FBDF4FD7AF9A
Load command 11
       cmd LC_BUILD_VERSION
   cmdsize 32
  platform 1
       sdk 14.0
     minos 12.0
    ntools 1
      tool 4
   version 18.1.3
Load command 12
          cmd LC_LOAD_DYLIB
      cmdsize 40
         name /opt/from.dylib (offset 24)
   time stamp 0 Thu Jan  1 00:00:00 1970
      current version 3.2.1
compatibility version 2.0.0
Load command 13
      cmd LC_FUNCTION_STARTS
  cmdsize 16
  dataoff 49312
 datasize 8
Load command 14
      cmd LC_DATA_IN_CODE
  cmdsize 16
  dataoff 49320
 datasize 0
Load command 15
      cmd LC_CODE_SIGNATURE
  cmdsize 16
  dataoff 49456
 datasize 544
`,
  symbols: `0000000000000420 0e 01 0000 00000002 _helper

0000000000000408 0f 01 0080 0000000a _spare

0000000000000440 0f 01 0000 00000011 _run

0000000000008000 0f 04 0000 00000016 _number

0000000000000000 01 00 0100 0000001e _from_lib

`,
  starts: `/tmp/tiny.dylib [arm64]:
    -function_starts:
        0x00000408  _spare
        0x00000420  _helper
        0x00000440  _run
`,
  exports: `/tmp/tiny.dylib [arm64]:
    -exports:
        offset      symbol
        0x00008000  _number
        0x00000408  _spare [weak_def]
        0x00000440  _run
`,
  binds: `/tmp/tiny.dylib [arm64]:
    -imports:
      0x0000  _from_lib  (from from)
      0x0001  _spare  (from weak-coalesce)
`,
  signature: `Executable=/private/tmp/tiny.dylib
Identifier=tiny.dylib
Format=Mach-O thin (arm64)
CodeDirectory v=20400 size=520 flags=0x20002(adhoc,linker-signed) hashes=13+0 location=embedded
Hash type=sha256 size=32
CandidateCDHash sha256=0123456789abcdef0123456789abcdef01234567
Hash choices=sha256
Page size=4096
CDHash=0123456789abcdef0123456789abcdef01234567
Signature=adhoc
Info.plist=not bound
TeamIdentifier=not set
Sealed Resources=none
Internal requirements=none
`,
  entitlements: "",
};
export type Texts = typeof TEXTS;

writeFileSync(join(temp, "tiny.dylib"), TINY);

/** The tools' answers about the dylib, read from their texts as the survey reads them. */
export function factsOf(t: Texts, name = "tiny.dylib"): FileFacts {
  const slices = slicesAt({ by: "lipo", value: parseArchs(t.archs) }, [0, 0]);
  assert.ok(got(slices));
  for (const s of slices.value) {
    s.header = answer("otool", () => parseHeader(t.header));
    s.load = answer("otool", () => parseLoad(t.load));
    s.symbols = answer("nm", () => parseSymbols(t.symbols));
    s.starts = answer("dyld_info", () => parseStarts(t.starts));
    s.exports = answer("dyld_info", () => parseExports(t.exports));
    s.binds = answer("dyld_info", () => parseBinds(t.binds));
    s.signature = answer("codesign", () => parseSignature(t.signature));
    s.entitlements = { by: "codesign", value: t.entitlements };
    Object.assign(s, crossCheck(s));
  }
  return { path: join(temp, name), slices };
}

/** The dylib with more bytes after its end, as a file of its own, and otool's text about it. `numbers`
 * are the values changed in its load commands: the command's place, otool's label, the offset in the
 * command, the value. The last segment grows over the new bytes, and the hash of the first page, which
 * holds the commands, is made right again. `filetype` is the header's: 6 for a dylib, 10 for a dSYM. */
export function grown(
  name: string,
  more: Buffer,
  numbers: readonly [number, string, number, number][],
  filetype = 6,
): string {
  const file = Buffer.concat([TINY, more]);
  file.writeUInt32LE(filetype, 12);
  const size = file.length - 49152;
  let { load } = TEXTS;
  for (const [index, label, at, value] of [[3, "vmsize", 32, size], [3, "filesize", 48, size], ...numbers] as const) {
    let o = 32;
    for (let i = 0; i < index; i++) o += file.readUInt32LE(o + 4);
    file.writeUInt32LE(value, o + at);
    const line = new RegExp(`(Load command ${index}\\n(?:.*\\n)*? *${label} )\\S+`);
    assert.match(load, line);
    load = load.replace(line, (_, before) => `${before}${value}`);
  }
  const signature = numbers.find(([index, label]) => index === 15 && label === "dataoff")?.[3] ?? 49456;
  const directory = signature + file.readUInt32BE(signature + 16);
  const hash = createHash("sha256").update(file.subarray(0, 4096)).digest();
  hash.copy(file, directory + file.readUInt32BE(directory + 16));
  writeFileSync(join(temp, name), file);
  return load;
}

/** One text with one passage replaced; the passage must be there. */
export function change(what: keyof Texts, from: string, to: string, t: Texts = TEXTS): Texts {
  assert.ok(t[what].includes(from), `${what} has no ${JSON.stringify(from)}`);
  return { ...t, [what]: t[what].replace(from, () => to) };
}
export const compared = (t: Texts) => compareFile(factsOf(t), temp);
export const tallied = (c: Compared, print?: (line: string) => void) => {
  const tally = new Tally(print);
  tally.add(c);
  return tally;
};
export const printed = (c: Compared) => {
  const lines: string[] = [];
  tallied(c, (l) => lines.push(l.replace(join(temp, "tiny.dylib"), "FILE")));
  return lines;
};
