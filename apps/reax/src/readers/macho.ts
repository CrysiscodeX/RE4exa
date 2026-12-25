// Mach-O depth: the header and every load command with its fields (dylibs with versions, rpaths,
// UUID, build version and tools, entry point, linkedit tables, encryption), and the code
// signature: the SuperBlob's blobs, each CodeDirectory (identifier, team, flags such as adhoc and
// linker-signed, hash type, page size) with its page hashes recomputed over the file, and the
// entitlements. Load commands are checked against llvm-objdump --macho --private-headers; the page
// hashes are checked against the bytes they cover, which needs no tool at all.
import { createHash } from "node:crypto";
import { threadOf } from "./entry.ts";
import { capNotes, NAME_CAP, Names } from "./limits.ts";

export interface LoadCommand {
  index: number;
  cmd: string;
  cmdsize: number;
  fields: Record<string, string | number>;
}

export interface CodeDirectory {
  slot: number;
  version: string;
  flags: string[];
  identifier: string;
  team: string | null;
  hashType: string;
  pageSize: number;
  codeLimit: number;
  codeSlots: number;
  specialSlots: number;
  /** Code pages whose recorded hash equals the hash of the bytes they cover. */
  pagesVerified: number;
  /** Special slots recomputed (requirements, entitlements, DER entitlements) and whether they match. */
  special: { slot: string; matches: boolean }[];
}

export interface CodeSignature {
  offset: number;
  size: number;
  blobs: { type: string; offset: number; length: number }[];
  codeDirectories: CodeDirectory[];
  entitlements: string | null;
  derEntitlements: boolean;
  /** A CMS (certificate) signature is present: signed with an identity, not ad hoc. */
  cms: boolean;
}

export interface MachoDetail {
  arch: string;
  base: number;
  header: { filetype: string; flags: string[]; ncmds: number; sizeofcmds: number };
  loadCommands: LoadCommand[];
  signature: CodeSignature | null;
  notes: string[];
}

// The names of mach-o/loader.h. A command, file type or platform without one is given as its number.
const LC: Record<number, string> = {
  1: "LC_SEGMENT",
  2: "LC_SYMTAB",
  3: "LC_SYMSEG",
  4: "LC_THREAD",
  5: "LC_UNIXTHREAD",
  6: "LC_LOADFVMLIB",
  7: "LC_IDFVMLIB",
  8: "LC_IDENT",
  9: "LC_FVMFILE",
  10: "LC_PREPAGE",
  11: "LC_DYSYMTAB",
  12: "LC_LOAD_DYLIB",
  13: "LC_ID_DYLIB",
  14: "LC_LOAD_DYLINKER",
  15: "LC_ID_DYLINKER",
  16: "LC_PREBOUND_DYLIB",
  17: "LC_ROUTINES",
  18: "LC_SUB_FRAMEWORK",
  19: "LC_SUB_UMBRELLA",
  20: "LC_SUB_CLIENT",
  21: "LC_SUB_LIBRARY",
  22: "LC_TWOLEVEL_HINTS",
  23: "LC_PREBIND_CKSUM",
  25: "LC_SEGMENT_64",
  26: "LC_ROUTINES_64",
  27: "LC_UUID",
  29: "LC_CODE_SIGNATURE",
  30: "LC_SEGMENT_SPLIT_INFO",
  32: "LC_LAZY_LOAD_DYLIB",
  33: "LC_ENCRYPTION_INFO",
  34: "LC_DYLD_INFO",
  36: "LC_VERSION_MIN_MACOSX",
  37: "LC_VERSION_MIN_IPHONEOS",
  38: "LC_FUNCTION_STARTS",
  39: "LC_DYLD_ENVIRONMENT",
  41: "LC_DATA_IN_CODE",
  42: "LC_SOURCE_VERSION",
  43: "LC_DYLIB_CODE_SIGN_DRS",
  44: "LC_ENCRYPTION_INFO_64",
  45: "LC_LINKER_OPTION",
  46: "LC_LINKER_OPTIMIZATION_HINT",
  47: "LC_VERSION_MIN_TVOS",
  48: "LC_VERSION_MIN_WATCHOS",
  49: "LC_NOTE",
  50: "LC_BUILD_VERSION",
  54: "LC_ATOM_INFO",
  55: "LC_FUNCTION_VARIANTS",
  56: "LC_FUNCTION_VARIANT_FIXUPS",
  57: "LC_TARGET_TRIPLE",
  2147483672: "LC_LOAD_WEAK_DYLIB",
  2147483676: "LC_RPATH",
  2147483679: "LC_REEXPORT_DYLIB",
  2147483682: "LC_DYLD_INFO_ONLY",
  2147483683: "LC_LOAD_UPWARD_DYLIB",
  2147483688: "LC_MAIN",
  2147483699: "LC_DYLD_EXPORTS_TRIE",
  2147483700: "LC_DYLD_CHAINED_FIXUPS",
  2147483701: "LC_FILESET_ENTRY",
};
const FILETYPE = [
  "",
  "OBJECT",
  "EXECUTE",
  "FVMLIB",
  "CORE",
  "PRELOAD",
  "DYLIB",
  "DYLINKER",
  "BUNDLE",
  "DYLIB_STUB",
  "DSYM",
  "KEXT_BUNDLE",
  "FILESET",
  "GPU_EXECUTE",
  "GPU_DYLIB",
];
const MH_FLAGS: [number, string][] = [
  [0x1, "NOUNDEFS"],
  [0x2, "INCRLINK"],
  [0x4, "DYLDLINK"],
  [0x8, "BINDATLOAD"],
  [0x10, "PREBOUND"],
  [0x20, "SPLIT_SEGS"],
  [0x40, "LAZY_INIT"],
  [0x80, "TWOLEVEL"],
  [0x100, "FORCE_FLAT"],
  [0x200, "NOMULTIDEFS"],
  [0x400, "NOFIXPREBINDING"],
  [0x800, "PREBINDABLE"],
  [0x1000, "ALLMODSBOUND"],
  [0x2000, "SUBSECTIONS_VIA_SYMBOLS"],
  [0x4000, "CANONICAL"],
  [0x8000, "WEAK_DEFINES"],
  [0x10000, "BINDS_TO_WEAK"],
  [0x20000, "ALLOW_STACK_EXECUTION"],
  [0x40000, "ROOT_SAFE"],
  [0x80000, "SETUID_SAFE"],
  [0x100000, "NO_REEXPORTED_DYLIBS"],
  [0x200000, "PIE"],
  [0x400000, "DEAD_STRIPPABLE_DYLIB"],
  [0x800000, "HAS_TLV_DESCRIPTORS"],
  [0x1000000, "NO_HEAP_EXECUTION"],
  [0x2000000, "APP_EXTENSION_SAFE"],
  [0x4000000, "NLIST_OUTOFSYNC_WITH_DYLDINFO"],
  [0x8000000, "SIM_SUPPORT"],
  [0x10000000, "IMPLICIT_PAGEZERO"],
  [0x80000000, "DYLIB_IN_CACHE"],
];
const PLATFORM = [
  "unknown",
  "macos",
  "ios",
  "tvos",
  "watchos",
  "bridgeos",
  "maccatalyst",
  "iossimulator",
  "tvossimulator",
  "watchossimulator",
  "driverkit",
  "visionos",
  "visionossimulator",
  "firmware",
  "sepos",
  "macos_exclavecore",
  "macos_exclavekit",
  "ios_exclavecore",
  "ios_exclavekit",
  "tvos_exclavecore",
  "tvos_exclavekit",
  "watchos_exclavecore",
  "watchos_exclavekit",
  "visionos_exclavecore",
  "visionos_exclavekit",
];
const platformName = (v: number) => (v === 0xffffffff ? "any" : (PLATFORM[v] ?? `platform ${v}`));
const CS_FLAGS: [number, string][] = [
  [0x1, "valid"],
  [0x2, "adhoc"],
  [0x4, "get-task-allow"],
  [0x100, "hard"],
  [0x200, "kill"],
  [0x400, "check-expiration"],
  [0x800, "restrict"],
  [0x1000, "enforcement"],
  [0x2000, "library-validation"],
  [0x10000, "runtime"],
  [0x20000, "linker-signed"],
];
/** The names of the bits set in `v`, then what is left without a name as one hex number. */
function flagNames(v: number, names: readonly [number, string][]): string[] {
  const rest = names.reduce((left, [bit]) => left & ~bit, v) >>> 0;
  return [...names.filter(([bit]) => v & bit).map(([, n]) => n), ...(rest ? [`0x${rest.toString(16)}`] : [])];
}
const HASH = ["none", "sha1", "sha256", "sha256-truncated", "sha384"];
const BLOB: Record<number, string> = {
  0: "CodeDirectory",
  1: "InfoSlot",
  2: "Requirements",
  3: "ResourceDir",
  4: "Application",
  5: "Entitlements",
  7: "DEREntitlements",
  65536: "CMSSignature",
};

/** X.Y.Z from Mach-O's nibble-packed version (xxxx.yy.zz). */
export const xyz = (v: number) => `${v >>> 16}.${(v >>> 8) & 0xff}.${v & 0xff}`;

function hashOf(type: number, data: Uint8Array): Buffer | null {
  if (type === 1) return createHash("sha1").update(data).digest();
  if (type === 2) return createHash("sha256").update(data).digest();
  if (type === 3) return createHash("sha256").update(data).digest().subarray(0, 20);
  if (type === 4) return createHash("sha384").update(data).digest();
  return null;
}

/** Digest length by hash type; a CodeDirectory's own hash size must agree. */
const HASH_SIZE: Record<number, number> = { 1: 20, 2: 32, 3: 20, 4: 48 };
/** Most load commands read. */
const COMMAND_CAP = 8192;
/** Bytes of each command's fixed fields, for the commands whose fields are read. */
const COMMAND_SIZE: Record<number, number> = {
  1: 24,
  2: 24,
  4: 16,
  5: 16,
  12: 24,
  13: 24,
  14: 12,
  15: 12,
  25: 24,
  27: 24,
  29: 16,
  30: 16,
  32: 24,
  33: 20,
  34: 48,
  36: 16,
  37: 16,
  38: 16,
  39: 12,
  41: 16,
  42: 16,
  43: 16,
  44: 20,
  46: 16,
  47: 16,
  48: 16,
  50: 24,
  2147483672: 24,
  2147483676: 12,
  2147483679: 24,
  2147483682: 48,
  2147483683: 24,
  2147483688: 24,
  2147483699: 16,
  2147483700: 16,
};

/** The commands that are 32-bit numbers and nothing else: their fields, as mach-o/loader.h names them. */
const NUMBERS: Record<number, readonly string[]> = {
  11: "ilocalsym nlocalsym iextdefsym nextdefsym iundefsym nundefsym tocoff ntoc modtaboff nmodtab extrefsymoff nextrefsyms indirectsymoff nindirectsyms extreloff nextrel locreloff nlocrel".split(
    " ",
  ),
  22: ["offset", "nhints"],
  54: ["dataoff", "datasize"],
  55: ["dataoff", "datasize"],
  56: ["dataoff", "datasize"],
};
/** The commands that are one text: LC_SUB_FRAMEWORK, LC_SUB_UMBRELLA, LC_SUB_CLIENT, LC_SUB_LIBRARY and
 * LC_TARGET_TRIPLE. */
const TEXTS: Record<number, string> = {
  18: "umbrella",
  19: "subUmbrella",
  20: "client",
  21: "subLibrary",
  57: "triple",
};
/** Bytes of the fixed fields of the other commands read by default: LC_ROUTINES, LC_PREBIND_CKSUM,
 * LC_ROUTINES_64, LC_LINKER_OPTION, LC_NOTE and LC_FILESET_ENTRY. */
const MORE_SIZES: Record<number, number> = { 17: 40, 23: 12, 26: 72, 45: 12, 49: 40, 2147483701: 32 };
const fixedSize = (cmd: number) =>
  COMMAND_SIZE[cmd] ?? MORE_SIZES[cmd] ?? (NUMBERS[cmd] ? 8 + 4 * NUMBERS[cmd].length : TEXTS[cmd] ? 12 : 0);
/** Most strings listed of one LC_LINKER_OPTION. */
const OPTION_CAP = 64;
/** Most commands named in the note on those whose fields are not read. */
const NAMED_CAP = 20;

/** A library command with this in the place of the time stamp is a dylib_use_command (macOS 15): flags
 * follow the versions, and then the name. */
const DYLIB_USE_MARKER = 0x1a741800;
const DYLIB_USE = ["weak-link", "reexport", "upward", "delayed-init"];
/** The names of the bits set, and what is left over as one hex number. */
function useFlags(v: number): string {
  const rest = Math.floor(v / 2 ** DYLIB_USE.length) * 2 ** DYLIB_USE.length;
  return [...DYLIB_USE.filter((_, i) => v & (1 << i)), ...(rest ? [`0x${rest.toString(16)}`] : [])].join(",") || "none";
}

/** How many of a CodeDirectory's page hashes match the slice's bytes, over the pages that both the
 * slice and the directory's hash array hold, and why the others were not checked. */
function checkPages(
  slice: Uint8Array,
  blob: Uint8Array,
  cd: { nCode: number; hashOffset: number; hashSize: number; hashType: number; pageLog: number; codeLimit: number },
  elsewhere: boolean,
): { verified: number; checked: number; why: string } {
  const none = (why: string) => ({ verified: 0, checked: 0, why });
  if (HASH_SIZE[cd.hashType] !== cd.hashSize)
    return none(`hash type ${cd.hashType} with ${cd.hashSize}-byte hashes is not read`);
  // 0 means one hash over everything; real pages are 4 KiB or 16 KiB
  if (cd.pageLog !== 0 && (cd.pageLog < 12 || cd.pageLog > 31))
    return none(`a page size of 2^${cd.pageLog} is not read`);
  if (elsewhere) return none("scattered pages and 64-bit limits are not read");
  const page = cd.pageLog ? 2 ** cd.pageLog : cd.codeLimit;
  const limit = Math.min(cd.codeLimit, slice.length);
  const pages = page ? Math.ceil(limit / page) : 0;
  const held = Math.max(0, Math.floor((blob.length - cd.hashOffset) / cd.hashSize));
  const checked = Math.min(cd.nCode, pages, held);
  let verified = 0;
  for (let i = 0; i < checked; i++) {
    const h = hashOf(cd.hashType, slice.subarray(i * page, Math.min((i + 1) * page, limit)))!;
    const at = cd.hashOffset + i * cd.hashSize;
    if (h.equals(blob.subarray(at, at + cd.hashSize))) verified++;
  }
  return { verified, checked, why: "they lie past the signed code, the slice or the hashes it holds" };
}

function signature(slice: Uint8Array, at: number, size: number, notes: string[]): CodeSignature | null {
  if (at + 12 > slice.length) {
    notes.push("LC_CODE_SIGNATURE points past the end of the slice");
    return null;
  }
  const d = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  if (d.getUint32(at, false) !== 0xfade0cc0) {
    notes.push("the code signature is not an embedded SuperBlob");
    return null;
  }
  const count = d.getUint32(at + 8, false);
  const cs: CodeSignature = {
    offset: at,
    size,
    blobs: [],
    codeDirectories: [],
    entitlements: null,
    derEntitlements: false,
    cms: false,
  };
  const blobData = new Map<number, Uint8Array>();
  let unread = Math.max(0, count - 64); // blobs past the cap, the slice or their own format
  for (let i = 0; i < Math.min(count, 64); i++) {
    const e = at + 12 + i * 8;
    if (e + 8 > slice.length) {
      unread += Math.min(count, 64) - i;
      break;
    }
    const type = d.getUint32(e, false);
    const off = at + d.getUint32(e + 4, false);
    if (off + 8 > slice.length) {
      unread++;
      continue;
    }
    const length = d.getUint32(off + 4, false);
    if (off + length > slice.length) unread++;
    cs.blobs.push({
      type: BLOB[type] ?? (type >= 0x1000 && type < 0x1005 ? "AlternateCodeDirectory" : `0x${type.toString(16)}`),
      offset: off,
      length,
    });
    blobData.set(type, slice.subarray(off, Math.min(slice.length, off + length)));
    if (type === 7) cs.derEntitlements = true;
    if (type === 0x10000) cs.cms = length > 8;
  }
  const entitlements = blobData.get(5);
  if (entitlements) cs.entitlements = new TextDecoder().decode(entitlements.subarray(8));
  for (const [type, blob] of blobData) {
    if (type !== 0 && !(type >= 0x1000 && type < 0x1005)) continue;
    const b = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    if (blob.length < 44 || b.getUint32(0, false) !== 0xfade0c02) {
      unread++;
      continue;
    }
    const version = b.getUint32(8, false);
    const flags = b.getUint32(12, false);
    const hashOffset = b.getUint32(16, false);
    const identOffset = b.getUint32(20, false);
    const nSpecial = b.getUint32(24, false);
    const nCode = b.getUint32(28, false);
    const codeLimit = b.getUint32(32, false);
    const hashSize = b.getUint8(36);
    const hashType = b.getUint8(37);
    const pageLog = b.getUint8(39);
    const pageSize = pageLog ? 2 ** pageLog : 0;
    // fields later versions added, when the blob holds them
    const later = (since: number, o: number, words: number) => {
      if (version < since) return 0;
      if (blob.length >= o + 4 * words) return words === 2 ? Number(b.getBigUint64(o, false)) : b.getUint32(o, false);
      unread++;
      return 0;
    };
    const scatter = later(0x20100, 44, 1);
    const teamOffset = later(0x20200, 48, 1);
    const codeLimit64 = later(0x20300, 56, 2);
    const names = new Names(blob);
    const r = checkPages(
      slice,
      blob,
      { nCode, hashOffset, hashSize, hashType, pageLog, codeLimit },
      scatter !== 0 || codeLimit64 !== 0,
    );
    if (r.verified < r.checked)
      notes.push(`${r.checked - r.verified} of ${nCode} code pages do not match their signed hash`);
    if (r.checked < nCode) notes.push(`${nCode - r.checked} of ${nCode} code pages could not be checked: ${r.why}`);
    // special slots count down from the hash array: -2 requirements, -5 entitlements, -7 DER
    const special: CodeDirectory["special"] = [];
    for (const [slot, blobType, name] of [
      [2, 2, "requirements"],
      [5, 5, "entitlements"],
      [7, 7, "der-entitlements"],
    ] as const) {
      if (slot > nSpecial || !blobData.has(blobType)) continue;
      const at = hashOffset - slot * hashSize;
      if (HASH_SIZE[hashType] !== hashSize || at < 0 || at + hashSize > blob.length) {
        notes.push(`the signed hash of the ${name} could not be read`);
        continue;
      }
      const h = hashOf(hashType, blobData.get(blobType)!)!;
      special.push({ slot: name, matches: h.equals(blob.subarray(at, at + hashSize)) });
    }
    cs.codeDirectories.push({
      slot: type,
      version: `0x${version.toString(16)}`,
      flags: flagNames(flags, CS_FLAGS),
      identifier: names.at(identOffset),
      team: teamOffset ? names.at(teamOffset) : null,
      hashType: HASH[hashType] ?? `type ${hashType}`,
      pageSize,
      codeLimit,
      codeSlots: nCode,
      specialSlots: nSpecial,
      pagesVerified: r.verified,
      special,
    });
    if (identOffset >= blob.length || teamOffset >= blob.length) unread++;
    notes.push(...names.notes());
  }
  if (unread) notes.push(`${unread} blobs of the code signature could not be read whole`);
  return cs;
}

/** One thin slice (`b` is the slice's own bytes, which the end of the file can cut), or null when
 * they do not hold a Mach-O header. */
export function machoDetail(b: Uint8Array, arch: string, base: number): MachoDetail | null {
  if (b.length < 28) return null;
  const notes: string[] = [];
  const be = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const magic = be.getUint32(0, false);
  const le = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const is64 = magic === 0xcffaedfe || magic === 0xfeedfacf;
  if (!le && !is64 && magic !== 0xfeedface) return null;
  const d = be;
  const u32 = (o: number) => d.getUint32(o, le);
  const hex64 = (o: number) => `0x${d.getBigUint64(o, le).toString(16)}`;
  /** A 64-bit number, as hex text where a JavaScript number would round it. */
  const u64 = (o: number) => {
    const v = d.getBigUint64(o, le);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : hex64(o);
  };
  const ncmds = u32(16);
  const sizeofcmds = u32(20);
  const flags = u32(24);
  const filetype = u32(12);
  const str = (o: number, end: number) => {
    let e = o;
    while (e < end && e < b.length && b[e] !== 0) e++;
    return new TextDecoder().decode(b.subarray(o, e));
  };
  /** Where the text at `o` ends: at its NUL, or else at `end`. */
  const nul = (o: number, end: number) => {
    const length = b.subarray(o, end).indexOf(0);
    return length < 0 ? end : o + length;
  };
  let badTexts = 0;
  /** The text of a load command at `o`, at most NAME_CAP bytes of it. */
  const textAt = (o: number, end: number) => {
    const e = nul(o, end);
    if (e < end && e - o <= NAME_CAP) return str(o, e);
    badTexts++;
    let cut = Math.min(e, o + NAME_CAP);
    while (cut < e && cut > o && (b[cut]! & 0xc0) === 0x80) cut--; // not in the middle of a character
    return str(o, cut);
  };
  const loadCommands: LoadCommand[] = [];
  const threads: string[] = []; // what of the thread commands could not be read
  let signatureAt: { off: number; size: number } | null = null;
  let short = 0;
  let options = 0; // strings of linker options that are not listed
  const unread = new Set<string>(); // the commands whose fields are not read
  let o = is64 ? 32 : 28;
  const limit = Math.min(b.length, o + sizeofcmds);
  for (let i = 0; i < ncmds; i++) {
    if (i >= COMMAND_CAP) {
      notes.push(`${ncmds} load commands; the first ${COMMAND_CAP} are read`);
      break;
    }
    if (o + 8 > limit) {
      notes.push(`the load commands are cut after ${i} of ${ncmds}`);
      break;
    }
    const cmd = u32(o);
    const cmdsize = u32(o + 4);
    if (cmdsize < 8 || o + cmdsize > limit) {
      notes.push(`load command ${i} has an impossible size ${cmdsize}`);
      break;
    }
    const name = LC[cmd] ?? `0x${cmd.toString(16)}`;
    const f: Record<string, string | number> = {};
    const end = o + cmdsize;
    if (cmdsize < fixedSize(cmd)) {
      short++;
      loadCommands.push({ index: i, cmd: name, cmdsize, fields: f });
      o = end;
      continue;
    }
    const start = o;
    /** The text whose offset in the command is the number at `at`: after the fixed fields, up to a NUL. */
    const text = (at: number) => {
      const from = start + u32(at);
      if (from >= start + fixedSize(cmd) && from < end) return textAt(from, end);
      badTexts++;
      return "";
    };
    switch (cmd) {
      case 0x1:
      case 0x19:
        f.segname = str(o + 8, o + 24);
        break;
      case 0x4:
      case 0x5: {
        const t = threadOf(d, o, end, le);
        f.flavor = t.flavors.join(",");
        if (t.pc !== null) f.pc = `0x${t.pc.toString(16)}`;
        if (t.unread) threads.push(t.unread);
        if (t.states > t.flavors.length)
          threads.push(`${name} has ${t.states} states, of which the first ${t.flavors.length} are named`);
        break;
      }
      case 0xc:
      case 0xd:
      case 0x20:
      case 0x80000018:
      case 0x8000001f:
      case 0x80000023: {
        const use = (cmd === 0xc || cmd === 0x80000018) && u32(o + 12) === DYLIB_USE_MARKER && u32(o + 8) >= 28;
        f.name = text(o + 8);
        if (!use) f.timestamp = u32(o + 12);
        f.currentVersion = xyz(u32(o + 16));
        f.compatibilityVersion = xyz(u32(o + 20));
        if (use && cmdsize >= 28) f.flags = useFlags(u32(o + 24));
        break;
      }
      case 0xe:
      case 0xf:
      case 0x27:
        f.name = text(o + 8);
        break;
      case 0x8000001c:
        f.path = text(o + 8);
        break;
      case 0x1b: {
        const h = Buffer.from(b.subarray(o + 8, o + 24))
          .toString("hex")
          .toUpperCase();
        f.uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        break;
      }
      case 0x32: {
        f.platform = platformName(u32(o + 8));
        f.minos = xyz(u32(o + 12));
        f.sdk = xyz(u32(o + 16));
        const ntools = u32(o + 20);
        f.ntools = ntools;
        for (let t = 0; t < ntools && o + 24 + t * 8 + 8 <= end; t++)
          f[`tool${t}`] = `${u32(o + 24 + t * 8)} ${xyz(u32(o + 28 + t * 8))}`;
        break;
      }
      case 0x24:
      case 0x25:
      case 0x2f:
      case 0x30:
        f.version = xyz(u32(o + 8));
        f.sdk = xyz(u32(o + 12));
        break;
      case 0x80000028:
        f.entryoff = u64(o + 8);
        f.stacksize = u64(o + 16);
        break;
      case 0x2a: {
        const v = d.getBigUint64(o + 8, le);
        f.version = [v >> 40n, (v >> 30n) & 0x3ffn, (v >> 20n) & 0x3ffn, (v >> 10n) & 0x3ffn, v & 0x3ffn].join(".");
        break;
      }
      case 0x2:
        f.symoff = u32(o + 8);
        f.nsyms = u32(o + 12);
        f.stroff = u32(o + 16);
        f.strsize = u32(o + 20);
        break;
      case 0x1d:
      case 0x1e:
      case 0x26:
      case 0x29:
      case 0x2b:
      case 0x2e:
      case 0x80000033:
      case 0x80000034:
        f.dataoff = u32(o + 8);
        f.datasize = u32(o + 12);
        if (cmd === 0x1d) signatureAt = { off: u32(o + 8), size: u32(o + 12) };
        break;
      case 0x22:
      case 0x80000022:
        for (const [k, at] of [
          ["rebase", 8],
          ["bind", 16],
          ["weakBind", 24],
          ["lazyBind", 32],
          ["export", 40],
        ] as const) {
          f[`${k}Off`] = u32(o + at);
          f[`${k}Size`] = u32(o + at + 4);
        }
        break;
      case 0x21:
      case 0x2c:
        f.cryptoff = u32(o + 8);
        f.cryptsize = u32(o + 12);
        f.cryptid = u32(o + 16);
        break;
      case 0x11:
        f.initAddress = `0x${u32(o + 8).toString(16)}`;
        f.initModule = u32(o + 12);
        for (let r = 1; r <= 6; r++) f[`reserved${r}`] = u32(o + 12 + r * 4);
        break;
      case 0x1a:
        f.initAddress = hex64(o + 8);
        f.initModule = u64(o + 16);
        for (let r = 1; r <= 6; r++) f[`reserved${r}`] = u64(o + 16 + r * 8);
        break;
      case 0x17:
        f.cksum = `0x${u32(o + 8).toString(16)}`;
        break;
      case 0x2d: {
        const count = u32(o + 8);
        f.count = count;
        let n = 0;
        for (let at = o + 12; n < Math.min(count, OPTION_CAP); n++) {
          const e = nul(at, end);
          if (e === end) break;
          f[`option${n}`] = textAt(at, end);
          at = e + 1;
        }
        options += count - n;
        break;
      }
      case 0x31:
        f.dataOwner = str(o + 8, o + 24);
        f.offset = u64(o + 24);
        f.size = u64(o + 32);
        break;
      case 0x80000035:
        f.vmaddr = hex64(o + 8);
        f.fileoff = u64(o + 16);
        f.entryId = text(o + 24);
        f.reserved = u32(o + 28);
        break;
      default:
        if (TEXTS[cmd]) f[TEXTS[cmd]] = text(o + 8);
        else if (NUMBERS[cmd])
          NUMBERS[cmd].forEach((field, k) => {
            f[field] = u32(o + 8 + k * 4);
          });
        else unread.add(name);
        break;
    }
    loadCommands.push({ index: i, cmd: name, cmdsize, fields: f });
    o = end;
  }
  if (o - (is64 ? 32 : 28) !== sizeofcmds && !notes.length)
    notes.push(`the load commands take ${o - (is64 ? 32 : 28)} bytes; the header says ${sizeofcmds}`);
  if (badTexts)
    notes.push(
      `${badTexts} texts of load commands are not whole: they start outside the part of their command that can hold text, do not end in it, or are longer than ${NAME_CAP} bytes`,
    );
  if (options)
    notes.push(`${options} linker options are not listed: more than ${OPTION_CAP} in one command, or not in it`);
  if (unread.size) {
    const more = unread.size - NAMED_CAP;
    const named = [...unread].slice(0, NAMED_CAP).join(", ");
    notes.push(`the fields of ${named}${more > 0 ? ` and ${more} other commands` : ""} are not read`);
  }
  if (short) notes.push(`${short} load commands are too short to hold their fields, which could not be read`);
  notes.push(...capNotes(threads));
  const sig = signatureAt as { off: number; size: number } | null;
  return {
    arch,
    base,
    header: {
      filetype: FILETYPE[filetype] || `0x${filetype.toString(16)}`,
      flags: flagNames(flags, MH_FLAGS),
      ncmds,
      sizeofcmds,
    },
    loadCommands,
    signature: sig ? signature(b, sig.off, sig.size, notes) : null,
    notes,
  };
}
