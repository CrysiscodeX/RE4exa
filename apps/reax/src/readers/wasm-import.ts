// The kind and the type of one import of a WebAssembly module, for the list readers/symbols.ts makes.

export function uleb(b: Uint8Array, o: number, end = b.length): { v: number; n: number } {
  let v = 0;
  let shift = 0;
  for (let i = 0; i < 10 && o + i < Math.min(end, b.length); i++) {
    const x = b[o + i]!;
    v += (x & 0x7f) * 2 ** shift;
    if ((x & 0x80) === 0) return { v, n: i + 1 };
    shift += 7;
  }
  throw new Error("a LEB128 number runs past its table");
}

/** Reads the kind and the type of the import at `start` as the core specification 3.0 writes them (binary format, 5.3
 * and 5.5.5), and returns where they end. An unknown encoding is an error: how long it is, and so where the next import
 * starts, is not known. */
export function wasmImport(b: Uint8Array, start: number, end: number): { kind: number; next: number } {
  let p = start;
  const byte = () => {
    if (p >= end) throw new Error("a type runs past its table");
    return b[p++]!;
  };
  const known = (what: string, ok: (v: number) => boolean) => {
    const v = byte();
    if (!ok(v)) throw new Error(`unknown ${what} 0x${v.toString(16).padStart(2, "0")}`);
    return v;
  };
  const number = (most: number) => {
    const { n } = uleb(b, p, end);
    if (n > most) throw new Error(`a number of ${n} bytes, where ${most} are the most`);
    p += n;
  };
  const abstract = (v: number) => v >= 0x69 && v <= 0x74; // the heap types exn to noexn
  const type = (what: string, other: (v: number) => boolean) => {
    const t = known(what, (v) => v === 0x63 || v === 0x64 || abstract(v) || other(v));
    const from = p;
    if ((t !== 0x63 && t !== 0x64) || abstract(byte())) return;
    // a type index: a signed number of 33 bits, in at most 5 bytes, that is not negative
    while (b[p - 1]! & 0x80 && p < from + 5) byte();
    if (b[p - 1]! > (p === from + 5 ? 0x0f : 0x3f))
      throw new Error(`unknown heap type 0x${Buffer.from(b.subarray(from, p)).toString("hex")}`);
  };
  const kind = byte();
  if (kind > 4) throw new Error(`unknown import kind ${kind}`);
  if (kind === 1) type("reference type", () => false);
  if (kind === 1 || kind === 2) {
    const flags = known("limits flags", (v) => v <= 7);
    for (let i = 0; i <= (flags & 1); i++) number(flags & 4 ? 10 : 5);
  }
  if (kind === 3) {
    type("value type", (v) => v >= 0x7b && v <= 0x7f);
    known("global mutability", (v) => v <= 1);
  }
  if (kind === 4) known("tag attribute", (v) => v === 0);
  if (kind === 0 || kind === 4) number(5);
  return { kind, next: p };
}
