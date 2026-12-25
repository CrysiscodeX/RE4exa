// The function ranges in an ELF file's unwind table, .eh_frame (Linux Standard Base Core, "Exception
// Frames"): a CIE says how the addresses in its entries are written, and each entry (FDE) has one range.
// Checked against llvm-dwarfdump (bench/oracle/symbols.json).
import type { ElfSec, R } from "./symbols.ts";

/** True for an .eh_frame that is only the end marker of the table, a zero length: the C runtime's last
 * object file (crtend.o) has one, for the linker to put after the entries of the others. */
export const onlyEndMarker = (r: R, sec: ElfSec) => sec.size === 4 && r.ok(sec.offset, 4) && r.u32(sec.offset) === 0;

/** How many bytes the LEB128 number at `o` has. */
function lebLength(b: Uint8Array, o: number, end: number): number {
  for (let n = 1; n <= 10 && o + n <= Math.min(end, b.length); n++) if ((b[o + n - 1]! & 0x80) === 0) return n;
  throw new Error("a LEB128 number runs past its table");
}

/** Each FDE's [start, size) in .eh_frame, in the pointer encoding its CIE names. Not listed but
 * counted: `bad`, whose range no address space of the file's width holds, and `lost`, whose CIE was
 * not read or which end before their range does. `stopped` says why the rest of the table was not read,
 * when it was not. */
export function ehFrame(
  r: R,
  sec: ElfSec,
  is64: boolean,
): { fdes: { start: bigint; size: number }[]; bad: number; lost: number; stopped: string | null } {
  const limit = 1n << (is64 ? 64n : 32n);
  let bad = 0;
  let lost = 0;
  const out: { start: bigint; size: number }[] = [];
  const cieEnc = new Map<number, number>();
  const end = sec.offset + sec.size;
  let o = sec.offset;
  const ptr = (p: number, enc: number): { v: bigint; n: number } => {
    const fmt = enc & 0x0f;
    let v: bigint;
    let n: number;
    switch (fmt) {
      case 0x00:
        v = is64 ? r.u64(p) : BigInt(r.u32(p));
        n = is64 ? 8 : 4;
        break;
      case 0x02:
        v = BigInt(r.u16(p));
        n = 2;
        break;
      case 0x03:
        v = BigInt(r.u32(p));
        n = 4;
        break;
      case 0x04:
        v = r.u64(p);
        n = 8;
        break;
      case 0x0a:
        v = BigInt(r.dv.getInt16(p, r.le));
        n = 2;
        break;
      case 0x0b:
        v = BigInt(r.i32(p));
        n = 4;
        break;
      case 0x0c:
        v = r.dv.getBigInt64(p, r.le);
        n = 8;
        break;
      default:
        throw new Error(`pointer encoding 0x${enc.toString(16)} is not read yet`);
    }
    // pc-relative: from the address of the field itself
    if ((enc & 0x70) === 0x10) v += sec.addr + BigInt(p - sec.offset);
    return { v, n };
  };
  /** The encoding of the addresses in a CIE's entries, or null when this reader cannot tell it. */
  const encodingOf = (body: number, next: number): number | null => {
    // version, augmentation string, code and data alignment, return register, augmentation data
    const version = r.u8(body + 4);
    if (version !== 1 && version !== 3) return null;
    let p = body + 5;
    let aug = "";
    while (p < next && r.u8(p) !== 0 && aug.length < 8) aug += String.fromCharCode(r.u8(p++));
    if (p >= next || r.u8(p++) !== 0) return null;
    if (!aug.startsWith("z")) return aug === "" || aug === "eh" ? 0x00 : null;
    p += lebLength(r.b, p, next); // code alignment
    p += lebLength(r.b, p, next); // data alignment
    p += version === 1 ? 1 : lebLength(r.b, p, next); // return address register
    p += lebLength(r.b, p, next); // length of the augmentation data
    for (const c of aug.slice(1)) {
      if (c === "S" || c === "B") continue; // no data
      if (p >= next) return null;
      const enc = r.u8(p++);
      if (c === "R") {
        // absolute or relative to the field: other bases, and pointers to pointers, are not known here
        const known = (enc & 0xe0) === 0 && [0x00, 0x02, 0x03, 0x04, 0x0a, 0x0b, 0x0c].includes(enc & 0x0f);
        return known ? enc : null;
      }
      if (c === "P") p += ptr(p, enc & 0x0f).n;
      else if (c !== "L") return null;
    }
    return 0x00;
  };
  let stopped: string | null = null;
  try {
    while (o + 4 <= end) {
      let len = r.u32(o);
      if (len === 0) {
        // an end marker, but the section may go on after it: readelf reads the entries there too
        o += 4;
        continue;
      }
      let hdr = 4;
      if (len === 0xffffffff) {
        len = Number(r.u64(o + 4));
        hdr = 12;
      }
      const body = o + hdr;
      const next = body + len;
      if (next > end) throw new Error("an entry runs past the section");
      if (len < 4) lost++;
      else if (r.u32(body) === 0) {
        let enc: number | null = null;
        try {
          enc = encodingOf(body, next);
        } catch {
          // cut short, or a pointer of a kind this reader does not know: its entries are counted
        }
        if (enc !== null) cieEnc.set(o, enc);
      } else {
        const enc = cieEnc.get(body - r.u32(body));
        const start = enc === undefined ? null : ptr(body + 4, enc);
        const range = enc === undefined || start === null ? null : ptr(body + 4 + start.n, enc & 0x0f);
        if (start === null || range === null || body + 4 + start.n + range.n > next) lost++;
        else if (start.v < 0n || range.v < 0n || start.v + range.v > limit) bad++;
        else out.push({ start: start.v, size: Number(range.v) });
      }
      o = next;
    }
  } catch (e) {
    stopped = (e as Error).message;
  }
  return { fdes: out, bad, lost, stopped };
}
