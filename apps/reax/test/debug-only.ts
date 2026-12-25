// Mach-O files for the tests of what reax says where a file lists sections and holds the bytes of few of them: the
// headers of a dSYM, made from the program's, and files built field by field.

/** A 64-bit little-endian Mach-O program with the headers dsymutil-18 gives a dSYM that keeps the bytes of __eh_frame:
 * every other section of a loaded segment has the offset 0, and the place of __TEXT in the file is that of those bytes. */
export function asDsym(program: Buffer): Buffer {
  const b = Buffer.from(program);
  for (let i = 0, o = 32; i < program.readUInt32LE(16); i++, o += program.readUInt32LE(o + 4)) {
    if (program.readUInt32LE(o) !== 0x19 || program.toString("latin1", o + 8, o + 18) === "__LINKEDIT") continue;
    b.fill(0, o + 40, o + 56);
    for (let s = o + 72; s < o + program.readUInt32LE(o + 4); s += 80) {
      const offset = program.readUInt32LE(s + 48);
      const kept = program.toString("latin1", s, s + 11) === "__eh_frame\0";
      b.writeUInt32LE(kept ? offset : 0, s + 48);
      if (!kept) continue;
      b.writeBigUInt64LE(BigInt(offset), o + 40);
      program.copy(b, o + 48, s + 40, s + 48);
    }
  }
  return b;
}

type Num = number | bigint;
/** A section's name, address, size and offset, its type, and the name of its segment when that is another one. */
export type MachoSection = [name: string, addr: Num, size: Num, offset: number, type?: number, segment?: string];
/** A segment's name, address and size in memory, its offset and size in the file, and its sections. */
export type MachoSegment = [name: string, addr: Num, size: Num, offset: Num, fileSize: Num, sections?: MachoSection[]];

/** The headers of an arm64 Mach-O program with these segments, and `room` more bytes: what the headers list need not be
 * in the file. */
export function macho(segments: MachoSegment[], room = 0): Buffer {
  const sizes = segments.map(([, , , , , sections = []]) => 72 + sections.length * 80);
  const commands = sizes.reduce((n, x) => n + x, 0);
  const b = Buffer.alloc(32 + commands + room);
  [0xfeedfacf, 0x100000c, 0, 2, segments.length, commands].forEach((v, i) => {
    b.writeUInt32LE(v, i * 4);
  });
  let o = 32;
  segments.forEach(([name, addr, size, offset, fileSize, sections = []], i) => {
    b.writeUInt32LE(0x19, o);
    b.writeUInt32LE(sizes[i]!, o + 4);
    b.write(name, o + 8, 16, "latin1");
    [addr, size, offset, fileSize].forEach((v, k) => {
      b.writeBigUInt64LE(BigInt(v), o + 24 + k * 8);
    });
    b.writeUInt32LE(5, o + 56);
    b.writeUInt32LE(5, o + 60);
    b.writeUInt32LE(sections.length, o + 64);
    sections.forEach(([title, at, length, place, type = 0, segment = name], k) => {
      const s = o + 72 + k * 80;
      b.write(title, s, 16, "latin1");
      b.write(segment, s + 16, 16, "latin1");
      b.writeBigUInt64LE(BigInt(at), s + 32);
      b.writeBigUInt64LE(BigInt(length), s + 40);
      b.writeUInt32LE(place, s + 48);
      b.writeUInt32LE(type, s + 64);
    });
    o += sizes[i]!;
  });
  return b;
}
