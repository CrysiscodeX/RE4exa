// ELF notes: the note sections (or, without section headers, the PT_NOTE segments) and what the
// well-known ones say: the GNU build ID, ABI tag and property note (x86 IBT/SHSTK and ISA level,
// AArch64 BTI/PAC), the Go build ID, FDO packaging metadata, and GNU build attributes. Checked against
// llvm-readobj --notes and, for the build attributes, GNU readelf -nW (bench/oracle/notes.json).
import type { LayoutSlice } from "./layout.ts";
import { budget, capNotes, NAME_CAP, Names, quote } from "./limits.ts";

/** Most notes listed. */
const NOTES_CAP = 100_000;
/** What is left of the bounds, over every section: sections can overlap, and then a note is read
 * once for each. */
interface Room {
  bytes: number;
  notes: number;
  names: Names;
}

export interface Note {
  /** The section that holds it, or "PT_NOTE" for a segment-only file. */
  in: string;
  offset: number;
  owner: string;
  type: number;
  /** The type's name for this owner, or null when reax does not know it. */
  typeName: string | null;
  descSize: number;
  /** The first 256 bytes of the descriptor, as hex. */
  desc: string;
  buildId?: string;
  abi?: { os: string; version: string };
  properties?: { type: string; values: string[] }[];
  goBuildId?: string;
  packaging?: string;
  /** What a GNU build attribute note says. A number is text (0x…), or readelf's word for it. */
  attribute?: { name: string; value: string | boolean };
}

const GNU_TYPES: Record<number, string> = {
  1: "NT_GNU_ABI_TAG",
  2: "NT_GNU_HWCAP",
  3: "NT_GNU_BUILD_ID",
  4: "NT_GNU_GOLD_VERSION",
  5: "NT_GNU_PROPERTY_TYPE_0",
};
const ABI_OS = ["Linux", "Hurd", "Solaris", "FreeBSD", "NetBSD", "Syllable", "NaCl"];
const X86_FEATURES: [number, string][] = [
  [1, "IBT"],
  [2, "SHSTK"],
];
const X86_ISA: [number, string][] = [
  [1, "x86-64-baseline"],
  [2, "x86-64-v2"],
  [4, "x86-64-v3"],
  [8, "x86-64-v4"],
];
const AARCH64_FEATURES: [number, string][] = [
  [1, "BTI"],
  [2, "PAC"],
  [4, "GCS"],
];

/** The attributes of GNU build attribute notes that have a number, from 1 on. */
const ATTRIBUTES = ["version", "stack protector", "relro", "stack size", "tool", "ABI", "PIC", "short enum"];
/** The numbers GNU readelf has words for, by the attribute's number. */
const VALUE_WORDS: Record<number, Record<string, string>> = {
  2: { "0x0": "off", "0x1": "on", "0x2": "all", "0x3": "strong", "0x4": "explicit" },
  7: { "0x0": "static", "0x1": "pic", "0x2": "PIC", "0x3": "pie", "0x4": "PIE" },
};
const HEX = "0123456789abcdef";
/** Where a number of up to 8 bytes is written. */
const digits = Buffer.from("0x0000000000000000", "latin1");

const bits = (v: number, names: [number, string][]) => names.filter(([b]) => (v & b) !== 0).map(([, n]) => n);

function properties(d: DataView, is64: boolean): { type: string; values: string[] }[] {
  const out: { type: string; values: string[] }[] = [];
  const align = is64 ? 8 : 4;
  let o = 0;
  while (o + 8 <= d.byteLength) {
    const type = d.getUint32(o, true);
    const size = d.getUint32(o + 4, true);
    const v = size >= 4 && o + 12 <= d.byteLength ? d.getUint32(o + 8, true) : 0;
    if (type === 0xc0000002) out.push({ type: "x86 feature", values: bits(v, X86_FEATURES) });
    else if (type === 0xc0008002) out.push({ type: "x86 ISA needed", values: bits(v, X86_ISA) });
    else if (type === 0xc0010001 || type === 0xc0008001) out.push({ type: "x86 ISA used", values: bits(v, X86_ISA) });
    else if (type === 0xc0000000) out.push({ type: "aarch64 feature", values: bits(v, AARCH64_FEATURES) });
    else out.push({ type: `0x${type.toString(16)}`, values: [] });
    o += 8 + Math.ceil(size / align) * align;
  }
  return out;
}

/** True when b[o, end) holds nothing but zeros. */
function zeros(b: Uint8Array, o: number, end: number): boolean {
  let i = o;
  while (i < end && b[i] === 0) i++;
  return i >= end;
}

/** What the name field b[at, end) of a GNU build attribute note says: "GA", the kind of the value (* a number,
 * $ text, + true, ! false), the attribute (a byte from 1 to 8, or a printable name and a NUL), the value, and
 * a NUL that closes the field. A number has its lowest byte first in files of either byte order. Null when the
 * field has another form or holds more than that. */
function buildAttribute(b: Buffer, at: number, end: number, names: Names): Note["attribute"] | null {
  // the closing NUL also ends the loops below inside the field
  if (end - at < 5 || b[end - 1] !== 0) return null;
  const kind = b[at + 2];
  const id = b[at + 3]!;
  // where the value starts
  let o = at + 4;
  if (id < 1 || id > ATTRIBUTES.length) {
    if (id < 0x20 || id > 0x7e) return null;
    while (b[o]! >= 0x20 && b[o]! <= 0x7e) o++;
    if (b[o++] !== 0) return null;
  }
  let value: string | boolean;
  if (kind === 0x2b || kind === 0x21) {
    if (!zeros(b, o, end)) return null;
    value = kind === 0x2b;
  } else if (kind === 0x24) {
    let e = o;
    while (e < end && b[e] !== 0) e++;
    if (!zeros(b, e, end)) return null;
    value = names.slice(o, e - o);
  } else if (kind === 0x2a && end - 1 - o <= 8) {
    // when the NUL of the attribute's name closes the field, no byte is left: the number is 0
    let n = 2;
    for (let i = end - 2; i >= o; i--) {
      const x = b[i]!;
      if (x > 15 || n > 2) digits[n++] = HEX.charCodeAt(x >> 4);
      if (x > 0 || n > 2) digits[n++] = HEX.charCodeAt(x & 15);
    }
    // in one piece: glued from parts, 100,000 numbers of 8 bytes kept 29 MiB instead of 25
    const text = n > 2 ? digits.toString("latin1", 0, n) : "0x0";
    value = VALUE_WORDS[id]?.[text] ?? text;
  } else return null;
  // a printable name is ASCII: one more byte than keep() takes, so that it counts a name it cuts
  const name = ATTRIBUTES[id - 1] ?? names.keep(b.toString("latin1", at + 3, Math.min(o - 1, at + 4 + NAME_CAP)));
  return { name, value };
}

/** Notes in [start, start+size) of the file. */
function parse(
  b: Uint8Array,
  start: number,
  size: number,
  where: string,
  le: boolean,
  is64: boolean,
  unread: string[],
  room: Room,
): Note[] {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const file = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const out: Note[] = [];
  let o = start;
  // how many notes are listed without all that their name field holds, and where the first of them is
  const goesOn = { count: 0, first: 0 };
  const unknown = { count: 0, first: 0 };
  const end = Math.min(b.length, start + size);
  if (start + size > b.length) unread.push(`${quote(where)} runs past the end of the file`);
  while (o + 12 <= end) {
    const namesz = d.getUint32(o, le);
    const descsz = d.getUint32(o + 4, le);
    const type = d.getUint32(o + 8, le);
    const nameAt = o + 12;
    // the property note is 8-aligned in 64-bit files; other notes are 4-aligned
    const descAt = nameAt + Math.ceil(namesz / 4) * 4;
    if (descAt + descsz > end) {
      unread.push(`the note at ${o} in ${quote(where)} runs past its end; it and what follows could not be read`);
      break;
    }
    room.bytes -= descAt + descsz - o;
    if (room.bytes < 0 || room.notes-- <= 0) {
      unread.push(
        `the notes of ${quote(where)} from ${o} on were not read: ${NOTES_CAP} notes, or more than the file holds`,
      );
      break;
    }
    const nameEnd = nameAt + namesz;
    const build = (type === 0x100 || type === 0x101) && namesz >= 2 && b[nameAt] === 0x47 && b[nameAt + 1] === 0x41;
    const attribute = build ? buildAttribute(file, nameAt, nameEnd, room.names) : null;
    if (attribute) {
      out.push({
        in: room.names.keep(where),
        offset: o,
        owner: room.names.keep("GA"),
        type,
        typeName: type === 0x100 ? "NT_GNU_BUILD_ATTRIBUTE_OPEN" : "NT_GNU_BUILD_ATTRIBUTE_FUNC",
        descSize: descsz,
        desc: file.toString("hex", descAt, descAt + Math.min(descsz, 256)),
        attribute,
      });
      o = descAt + Math.ceil(descsz / 4) * 4;
      continue;
    }
    let owner = "";
    let e = nameAt;
    for (; e < nameEnd && b[e] !== 0; e++) if (e - nameAt <= NAME_CAP) owner += String.fromCharCode(b[e]!);
    const less = zeros(b, e, nameEnd) ? (build ? unknown : null) : goesOn;
    if (less && less.count++ === 0) less.first = o;
    owner = room.names.keep(owner);
    const desc = b.subarray(descAt, descAt + descsz);
    const dd = new DataView(desc.buffer, desc.byteOffset, desc.byteLength);
    const note: Note = {
      in: room.names.keep(where),
      offset: o,
      owner,
      type,
      typeName:
        owner === "GNU"
          ? (GNU_TYPES[type] ?? null)
          : owner === "Go" && type === 4
            ? "NT_GO_BUILD_ID"
            : owner === "FDO" && type === 0xcafe1a7e
              ? "NT_FDO_PACKAGING_METADATA"
              : null,
      descSize: descsz,
      desc: file.toString("hex", descAt, descAt + Math.min(descsz, 256)),
    };
    if (owner === "GNU" && type === 3) note.buildId = Buffer.from(desc).toString("hex");
    if (owner === "GNU" && type === 1 && descsz >= 16)
      note.abi = {
        os: ABI_OS[dd.getUint32(0, le)] ?? `os ${dd.getUint32(0, le)}`,
        version: `${dd.getUint32(4, le)}.${dd.getUint32(8, le)}.${dd.getUint32(12, le)}`,
      };
    if (owner === "GNU" && type === 5) note.properties = properties(dd, is64);
    if (owner === "Go" && type === 4) note.goBuildId = new TextDecoder().decode(desc);
    if (owner === "FDO" && type === 0xcafe1a7e) note.packaging = new TextDecoder().decode(desc).replace(/\0+$/, "");
    out.push(note);
    o =
      descAt +
      Math.ceil(descsz / (type === 5 && owner === "GNU" && is64 ? 8 : 4)) *
        (type === 5 && owner === "GNU" && is64 ? 8 : 4);
  }
  if (goesOn.count)
    unread.push(
      goesOn.count === 1
        ? `the name of the note at ${goesOn.first} in ${quote(where)} goes on after its first zero byte; what follows is not shown`
        : `the names of ${goesOn.count} notes in ${quote(where)}, the first at ${goesOn.first}, go on after their first zero byte; what follows is not shown`,
    );
  if (unknown.count)
    unread.push(
      unknown.count === 1
        ? `the note at ${unknown.first} in ${quote(where)} could not be read as a GNU build attribute; its name is shown as it is`
        : `${unknown.count} notes in ${quote(where)}, the first at ${unknown.first}, could not be read as GNU build attributes; their names are shown as they are`,
    );
  return out;
}

/** The file's notes, and what of them could not be read. */
export function elfNotes(b: Uint8Array, s: LayoutSlice): { notes: Note[]; unread: string[] } {
  const unread = [...s.notes];
  const le = b[5] !== 2;
  const is64 = b[4] === 2;
  const secs = s.sections.filter((x) => x.type === 7 && x.offset !== null);
  const room = { bytes: budget(b.length), notes: NOTES_CAP, names: new Names(b) };
  const notes = secs.length
    ? secs.flatMap((x) => parse(b, x.offset!, x.fileSize, x.name, le, is64, unread, room))
    : s.segments
        .filter((g) => g.type === 4 && g.offset !== null)
        .flatMap((g) => parse(b, g.offset!, g.fileSize, "PT_NOTE", le, is64, unread, room));
  return { notes, unread: capNotes([...unread, ...room.names.notes()]) };
}
