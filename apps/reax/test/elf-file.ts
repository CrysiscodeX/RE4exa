// An ELF file built field by field, for tests that need one no compiler writes: what it holds is
// known without reading it.
export interface ElfSection {
  name: string;
  type?: number;
  /** SHF_ALLOC when the section has an address and nothing is given here: it is loaded there. */
  flags?: number;
  data?: Buffer;
  addr?: bigint;
  /** What the header says, when not the data's place and length. */
  offset?: number;
  size?: number;
  link?: number;
  info?: number;
  entsize?: number;
}
export interface ElfSymbol {
  name: string;
  value: bigint | number;
  size?: bigint | number;
  type?: number;
  /** STB_GLOBAL when not given. */
  bind?: number;
  section: number;
}
export const REL = 1;
export const EXEC = 2;
export const DYN = 3;
export const [NOTYPE, DATA, FUNC, SECTION, FILE, TLS] = [0, 1, 2, 3, 4, 6];
export const ABS = 0xfff1;
export const COMMON = 0xfff2;
export const XINDEX = 0xffff;
export const [LOCAL, GLOBAL, WEAK] = [0, 1, 2];
export const [ARM, X86_64, AARCH64, RISCV] = [40, 62, 183, 243];

/** An ELF file, 32-bit for ARM and 64-bit for the others: the given sections from index 1, then
 * .symtab, .strtab, .symtab_shndx when there are section `numbers` for it, and .shstrtab. */
export function elf(
  type: number,
  sections: ElfSection[],
  symbols: ElfSymbol[] = [],
  numbers?: number[],
  machine = X86_64,
): Buffer {
  const wide = machine !== ARM;
  const [HEAD, HEADER, SYMBOL] = wide ? [64, 64, 24] : [52, 40, 16];
  /** Writes a number that is as wide as an address. */
  const word = (b: Buffer, v: bigint | number, o: number) =>
    wide ? b.writeBigUInt64LE(BigInt(v), o) : b.writeUInt32LE(Number(v), o);
  const text = (names: string[]) => Buffer.from(`\0${names.map((n) => `${n}\0`).join("")}`, "latin1");
  const at = (names: string[], i: number) => 1 + names.slice(0, i).reduce((n, x) => n + x.length + 1, 0);
  const table = Buffer.alloc((symbols.length + 1) * SYMBOL);
  const names = symbols.map((s) => s.name);
  const [info, shndx, value, size] = wide ? [4, 6, 8, 16] : [12, 14, 4, 8];
  symbols.forEach((s, i) => {
    const o = (i + 1) * SYMBOL;
    table.writeUInt32LE(s.name ? at(names, i) : 0, o);
    table[o + info] = ((s.bind ?? GLOBAL) << 4) | (s.type ?? FUNC);
    table.writeUInt16LE(s.section, o + shndx);
    word(table, s.value, o + value);
    word(table, s.size ?? 0, o + size);
  });
  const symtab = sections.length + 1;
  const words = Buffer.alloc((numbers ?? []).length * 4);
  numbers?.forEach((n, i) => {
    words.writeUInt32LE(n, i * 4);
  });
  const all: ElfSection[] = [
    { name: "", type: 0 },
    ...sections,
    { name: ".symtab", type: 2, data: table, link: symtab + 1, entsize: SYMBOL },
    { name: ".strtab", type: 3, data: text(names) },
    ...(numbers ? [{ name: ".symtab_shndx", type: 18, data: words, link: symtab }] : []),
    { name: ".shstrtab", type: 3 },
  ];
  all.at(-1)!.data = text(all.map((s) => s.name));
  const head = Buffer.alloc(HEAD + all.length * HEADER);
  head.write("\x7fELF", 0, "latin1");
  head.set([wide ? 2 : 1, 1, 1], 4);
  head.writeUInt16LE(type, 16);
  head.writeUInt16LE(machine, 18);
  word(head, HEAD, wide ? 40 : 32);
  [HEADER, all.length, all.length - 1].forEach((v, i) => {
    head.writeUInt16LE(v, (wide ? 58 : 46) + i * 2);
  });
  let end = head.length;
  all.forEach((s, i) => {
    const h = HEAD + i * HEADER;
    const length = s.data?.length ?? 0;
    const [flags, addr, offset, size, link, info, entsize] = wide
      ? [8, 16, 24, 32, 40, 44, 56]
      : [8, 12, 16, 20, 24, 28, 36];
    head.writeUInt32LE(
      at(
        all.map((x) => x.name),
        i,
      ),
      h,
    );
    head.writeUInt32LE(s.type ?? 1, h + 4);
    word(head, s.flags ?? (s.addr === undefined ? 0 : 2), h + flags);
    word(head, s.addr ?? 0, h + addr);
    word(head, s.offset ?? end, h + offset);
    word(head, s.size ?? length, h + size);
    head.writeUInt32LE(s.link ?? 0, h + link);
    head.writeUInt32LE(s.info ?? 0, h + info);
    word(head, s.entsize ?? 0, h + entsize);
    end += length;
  });
  return Buffer.concat([head, ...all.map((s) => s.data ?? Buffer.alloc(0))]);
}

/** A file of elf() as strip leaves a library: its only symbol table is the dynamic one. */
export function stripped(b: Buffer): Buffer {
  const out = Buffer.from(b);
  const [head, header] = out[4] === 2 ? [64, 64] : [52, 40];
  let h = head;
  while (out.readUInt32LE(h + 4) !== 2) h += header;
  out.writeUInt32LE(11, h + 4);
  out.write(".dynsym", out.lastIndexOf(".symtab\0", undefined, "latin1"), "latin1");
  return out;
}
