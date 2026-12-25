// Small Mach-O files built field by field, for facts that no compiler here writes into a file: a
// program that starts at LC_UNIXTHREAD, every header flag, debugger entries, symbols of every type.
// Not runnable programs; they exist so that LLVM's tools and reax read the same bytes. The field
// layouts are those of mach-o/loader.h and mach-o/nlist.h.

export const X86 = 7;
export const X86_64 = 0x1000007;
export const ARM = 12;
export const ARM64 = 0x100000c;
const SUBTYPE: Record<number, number> = { [X86]: 3, [X86_64]: 3, [ARM]: 9, [ARM64]: 0 };

/** Where the one segment, of 4096 bytes from the start of the file, is loaded. */
export const base = (cpu: number) => (cpu & 0x1000000 ? 0x100000000n : 0x1000n);
const SEGMENT = 0x1000;

export interface SynthSymbol {
  name: string;
  /** n_type, n_sect, n_desc and n_value. */
  type: number;
  sect?: number;
  desc?: number;
  value?: bigint;
}
export interface SynthMacho {
  cpu: number;
  /** MH_EXECUTE when absent. */
  filetype?: number;
  flags?: number;
  /** The load commands between the segment and the symbol table. */
  commands?: Buffer[];
  symbols?: SynthSymbol[];
}

/** 32-bit words, little-endian. */
export function words(...values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => {
    b.writeUInt32LE(v, i * 4);
  });
  return b;
}
const pointer = (wide: boolean, v: bigint) => {
  const b = Buffer.alloc(wide ? 8 : 4);
  if (wide) b.writeBigUInt64LE(v);
  else b.writeUInt32LE(Number(v));
  return b;
};

/** A load command and its bytes after the command and its size. */
export const command = (cmd: number, ...body: Buffer[]): Buffer => {
  const b = Buffer.concat(body);
  return Buffer.concat([words(cmd, 8 + b.length), b]);
};

/** A thread state: its flavor, the count of 32-bit words it gives, and `registers` registers of
 * `bytes` bytes, each of which holds another address of the segment. */
export function state(cpu: number, flavor: number, registers: number, bytes: 4 | 8, count?: number): Buffer {
  const values = Array.from({ length: registers }, (_, i) => pointer(bytes === 8, base(cpu) + BigInt(16 * (i + 1))));
  return Buffer.concat([words(flavor, count ?? (registers * bytes) / 4), ...values]);
}
const LC_UNIXTHREAD = 0x5;
const LC_MAIN = 0x80000028;
export const thread = (...states: Buffer[]) => command(LC_UNIXTHREAD, ...states);
export const main = (entryoff: bigint) => command(LC_MAIN, pointer(true, entryoff), pointer(true, 0n));

export function buildMacho(c: SynthMacho): Buffer {
  const wide = (c.cpu & 0x1000000) !== 0;
  const name = (s: string) => Buffer.from(s.padEnd(16, "\0"), "latin1");
  const at = base(c.cpu);
  const segment = command(
    wide ? 0x19 : 0x1,
    ...[name("__TEXT"), ...[at, BigInt(SEGMENT), 0n, BigInt(SEGMENT)].map((v) => pointer(wide, v)), words(7, 5, 1, 0)],
    ...[name("__text"), name("__TEXT"), pointer(wide, at + 0xf00n), pointer(wide, 0x100n)],
    words(0xf00, 2, 0, 0, 0x80000400, 0, 0, ...(wide ? [0] : [])),
  );
  let strings = "\0";
  const table = (c.symbols ?? []).map((s) => {
    const e = Buffer.alloc(8);
    e.writeUInt32LE(strings.length, 0);
    e.writeUInt8(s.type, 4);
    e.writeUInt8(s.sect ?? 0, 5);
    e.writeUInt16LE(s.desc ?? 0, 6);
    strings += `${s.name}\0`;
    return Buffer.concat([e, pointer(wide, s.value ?? 0n)]);
  });
  const entries = Buffer.concat(table);
  const symtab = command(0x2, words(SEGMENT, table.length, SEGMENT + entries.length, strings.length));
  const commands = [segment, ...(c.commands ?? []), ...(c.symbols ? [symtab] : [])];
  const all = Buffer.concat(commands);
  const header = words(
    ...[wide ? 0xfeedfacf : 0xfeedface, c.cpu, SUBTYPE[c.cpu] ?? 0, c.filetype ?? 2, commands.length, all.length],
    ...[c.flags ?? 0, ...(wide ? [0] : [])],
  );
  const front = Buffer.concat([header, all]);
  return Buffer.concat([front, Buffer.alloc(Math.max(0, SEGMENT - front.length)), entries, Buffer.from(strings)]);
}

/** Symbols of every type, in the numbers of nlist.h: 1 is N_EXT, 0xe N_SECT, 2 N_ABS, 0x10 N_PEXT;
 * in the description 0x40 is N_WEAK_REF and 0x80 N_WEAK_DEF or, undefined, N_REF_TO_WEAK. */
const KINDS: SynthSymbol[] = [
  { name: "_undefined", type: 1 },
  { name: "_weak_import", type: 1, desc: 0x40 },
  { name: "_ref_to_weak", type: 1, desc: 0x80 },
  { name: "_weak_import_of_weak", type: 1, desc: 0xc0 },
  { name: "_defined", type: 0xf, sect: 1, value: 0x100000f00n },
  { name: "_weak", type: 0xf, sect: 1, desc: 0x80, value: 0x100000f04n },
  { name: "_weak_hidden_when_unused", type: 0xf, sect: 1, desc: 0xc0, value: 0x100000f08n },
  { name: "_private_weak", type: 0x1f, sect: 1, desc: 0x80, value: 0x100000f0cn },
  { name: "_local", type: 0xe, sect: 1, value: 0x100000f10n },
  { name: "_absolute", type: 3, value: 0x1234n },
  { name: "_common", type: 1, desc: 0x200, value: 0x20n },
  { name: "_common_of_4_GiB", type: 1, desc: 0xc00, value: 0x100000000n },
  { name: "_common_private", type: 0x11, value: 0x30n },
];
/** What the linker leaves for the debugger about one source file: N_SO, N_OSO, N_BNSYM, N_FUN, N_ENSYM. */
const STABS: SynthSymbol[] = [
  { name: "/src/a.c", type: 0x64, sect: 1 },
  { name: "/src/a.o", type: 0x66, desc: 1 },
  { name: "", type: 0x2e, sect: 1, value: 0x100000f00n },
  { name: "_defined", type: 0x24, sect: 1, value: 0x100000f00n },
  { name: "", type: 0x4e, sect: 1, value: 0x4n },
];

/** Two indirect symbols (N_INDR), and the undefined one whose name they stand for: their value is where that name
 * is in the string table. */
const INDIRECT: SynthSymbol[] = [
  { name: "_malloc", type: 1 },
  { name: "_my_alloc", type: 0xb, value: 1n },
  { name: "_my_private_alloc", type: 0x1b, value: 1n },
];

/** The files in the answer key (bench/oracle/machofacts.json), by name. */
export const SYNTH_MACHO: Record<string, SynthMacho> = {
  "thread-x86_64": { cpu: X86_64, commands: [thread(state(X86_64, 4, 21, 8))] },
  "thread-i386": { cpu: X86, commands: [thread(state(X86, 1, 16, 4))] },
  "thread-arm64": { cpu: ARM64, commands: [thread(state(ARM64, 6, 34, 8))] },
  "thread-arm": { cpu: ARM, commands: [thread(state(ARM, 1, 17, 4))] },
  // x86_EXCEPTION_STATE64 has no program counter; the thread state follows it
  "thread-second-state": { cpu: X86_64, commands: [thread(state(X86_64, 6, 2, 8), state(X86_64, 4, 21, 8))] },
  "main-and-thread": { cpu: X86_64, commands: [thread(state(X86_64, 4, 21, 8)), main(0xf40n)] },
  "bundle-without-entry": { cpu: ARM64, filetype: 8 },
  "every-flag": { cpu: X86_64, filetype: 1, flags: 0xffffffff },
  "symbol-kinds": { cpu: X86_64, filetype: 1, symbols: KINDS },
  "symbols-and-stabs": { cpu: X86_64, symbols: [...STABS, ...KINDS.slice(4, 5)] },
  "only-stabs": { cpu: X86_64, symbols: STABS },
  "only-commons": { cpu: ARM64, filetype: 1, symbols: KINDS.slice(10) },
  "indirect-symbols": { cpu: ARM64, filetype: 1, symbols: INDIRECT },
};
