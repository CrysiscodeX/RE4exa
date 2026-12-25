// Small ELF files that hold GNU build attribute notes of every kind the format has, in both classes and byte
// orders, so that GNU readelf and reax read the same bytes. Not runnable programs. The bytes are written
// from the format, the Watermark specification of Fedora's annobin project, and not from reax's reader.
export interface ElfForm {
  name: string;
  is64: boolean;
  le: boolean;
  machine: number;
}

export const FORMS: ElfForm[] = [
  { name: "synth-elf64-le", is64: true, le: true, machine: 62 }, // x86-64
  { name: "synth-elf64-be", is64: true, le: false, machine: 22 }, // s390x
  { name: "synth-elf32-le", is64: false, le: true, machine: 3 }, // i386
  { name: "synth-elf32-be", is64: false, le: false, machine: 20 }, // PowerPC
];

export const OPEN = 0x100;
export const FUNC = 0x101;

export interface RawNote {
  /** The name field, all namesz bytes of it. */
  name: Buffer;
  type: number;
  /** True for the start and end address of the code the note speaks of, false for no descriptor. */
  range: boolean;
}

const latin1 = (s: string) => Buffer.from(s, "latin1");

/** A name field: "GA", the kind of the value (* a number, $ text, + true, ! false), the attribute (a number
 * from 1 to 8, or its name and a NUL) and the value, closed by a NUL. After true and false there is no
 * value, and the NUL of the attribute's name closes the field. */
export function nameField(kind: "*" | "$" | "+" | "!", attribute: number | string, value?: Buffer | string): Buffer {
  const named = typeof attribute === "string";
  return Buffer.concat([
    latin1(`GA${kind}`),
    named ? latin1(attribute) : Buffer.of(attribute),
    ...(named && value !== undefined ? [Buffer.of(0)] : []),
    typeof value === "string" ? latin1(value) : (value ?? Buffer.alloc(0)),
    Buffer.of(0),
  ]);
}

/** A number as `width` bytes, the lowest first. */
export function numberBytes(v: bigint, width: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b.subarray(0, width);
}

const n = numberBytes;
/** Every name field of the made file. */
const NAMES: Buffer[] = [
  nameField("$", 1, "3p890"), // version
  ...[0n, 1n, 2n, 3n, 4n, 5n].map((v) => nameField("*", 2, n(v, 1))), // stack protector
  nameField("*", 2, n(0n, 0)),
  nameField("+", 2),
  nameField("!", 2),
  nameField("+", 3), // relro
  nameField("!", 3),
  nameField("*", 4, n(0x2000n, 2)), // stack size
  nameField("$", 5, "annobin gcc 13.3.1 20240611"), // tool
  nameField("*", 6, n(0xc001100000012n, 7)), // ABI
  nameField("$", 6, "lp64"),
  ...[0n, 1n, 2n, 3n, 4n, 5n].map((v) => nameField("*", 7, n(v, 1))), // PIC
  nameField("*", 7, n(0n, 0)),
  nameField("+", 8), // short enum
  nameField("!", 8),
  nameField("*", "GOW", n(0xc52an, 2)),
  nameField("*", "FORTIFY", n(2n, 1)),
  nameField("*", "cf_protection", n(8n, 1)),
  nameField("*", "no bytes", n(0n, 0)),
  nameField("*", "one zero byte", n(0n, 1)),
  nameField("*", "a zero byte on top", n(0x7fn, 2)),
  nameField("*", "seven bytes", n(0xfedcba98765432n, 7)),
  nameField("*", "eight bytes", n(0xfedcba9876543210n, 8)),
  nameField("$", "text", "value"),
  nameField("$", "no text", ""),
  nameField("$", "number as text", "0x2"),
  // names that are also words for numbered attributes: readelf shows their numbers as numbers
  nameField("*", "PIC", n(2n, 1)),
  nameField("*", "stack protector", n(3n, 1)),
  nameField("+", "omit_frame_pointer"),
  nameField("!", "stack_realign"),
  // names of one more character each: the field's length takes every remainder of 4
  ...["p", "pa", "pad", "padd"].flatMap((s) => [
    nameField("+", s),
    nameField("$", s, "x"),
    nameField("*", s, n(9n, 1)),
  ]),
];

/** The notes of the made file: every name once as a note on a range of code and once as one on a function, once
 * with the addresses and once without. */
export const SYNTH_NOTES: Record<string, RawNote[]> = {
  ".gnu.build.attributes": NAMES.map((name, i) => ({ name, type: OPEN, range: i % 2 === 0 })),
  ".gnu.build.attributes.hot": NAMES.map((name, i) => ({ name, type: FUNC, range: i % 2 === 1 })),
};

/** An ELF file with one note section for each entry of `sections`. */
export function buildNotesElf(form: ElfForm, sections: Record<string, RawNote[]>): Buffer {
  const { is64, le } = form;
  const u16 = (v: number) => {
    const b = Buffer.alloc(2);
    if (le) b.writeUInt16LE(v);
    else b.writeUInt16BE(v);
    return b;
  };
  const u32 = (v: number) => {
    const b = Buffer.alloc(4);
    if (le) b.writeUInt32LE(v);
    else b.writeUInt32BE(v);
    return b;
  };
  /** An address, an offset or a size: as wide as the class says. */
  const word = (v: number) => (is64 ? Buffer.concat(le ? [u32(v), u32(0)] : [u32(0), u32(v)]) : u32(v));
  const padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  let start = 0x1000;
  const note = (x: RawNote) => {
    start += 0x10;
    const desc = x.range ? Buffer.concat([word(start), word(start + 0xc)]) : Buffer.alloc(0);
    return Buffer.concat([u32(x.name.length), u32(desc.length), u32(x.type), padded(x.name), desc]);
  };
  const names = Buffer.concat(["", ...Object.keys(sections), ".shstrtab"].map((s) => latin1(`${s}\0`)));
  const [ehsize, shentsize] = is64 ? [64, 64] : [52, 40];
  const bodies = [...Object.values(sections).map((x) => Buffer.concat(x.map(note))), padded(names)];
  // flags, address, link and info are 0; the notes are aligned to 4
  const header = (name: string | null, type: number, offset: number, size: number) =>
    Buffer.concat([
      u32(name === null ? 0 : names.indexOf(latin1(`\0${name}\0`)) + 1),
      u32(type),
      word(0),
      word(0),
      word(offset),
      word(size),
      u32(0),
      u32(0),
      word(type ? 4 : 0),
      word(0),
    ]);
  const headers = [header(null, 0, 0, 0)];
  let at = ehsize;
  [...Object.keys(sections), ".shstrtab"].forEach((name, i) => {
    headers.push(header(name, name === ".shstrtab" ? 3 : 7, at, bodies[i]!.length));
    at += bodies[i]!.length;
  });
  const ident = Buffer.alloc(16);
  ident.set([0x7f, 0x45, 0x4c, 0x46, is64 ? 2 : 1, le ? 1 : 2, 1]);
  const ehdr = [
    ident,
    ...[u16(3), u16(form.machine), u32(1)], // a shared object
    ...[word(0), word(0), word(at), u32(0)], // no entry point, no program headers; the section headers
    ...[u16(ehsize), u16(0), u16(0), u16(shentsize), u16(headers.length), u16(headers.length - 1)],
  ];
  return Buffer.concat([...ehdr, ...bodies, ...headers]);
}
