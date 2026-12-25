// One entry of a Mach-O symbol table and what its type and description say of the symbol
// (mach-o/nlist.h). Checked against llvm-nm -m (bench/oracle/machofacts.json).

const N_EXT = 0x01;
const N_TYPE = 0x0e;
const N_UNDF = 0x0;
/** Another name for a symbol: the value is where in the string table that symbol's name is. */
const N_INDR = 0xa;
const N_PBUD = 0xc;
/** On an undefined symbol: it may be missing when the program runs. */
const N_WEAK_REF = 0x40;
/** On a defined symbol: a weak definition. On an undefined one (N_REF_TO_WEAK) llvm-nm -m calls it
 * weak too. */
const N_WEAK_DEF = 0x80;

export interface Nlist {
  /** The name's offset in the string table. */
  strx: number;
  type: number;
  /** The section's number, counted from 1. */
  sect: number;
  /** A debugger entry, not a symbol of the program. */
  stab: boolean;
  /** Undefined but with a value: storage of that many bytes, which the linker places. */
  common: boolean;
  /** Common symbols included. */
  defined: boolean;
  bind: "local" | "global" | "weak";
  /** Null for an undefined, a common and an indirect symbol. */
  addr: string | null;
  /** A common symbol's bytes: null when no number holds them exactly, and for any other symbol. */
  size: number | null;
  /** The library of an undefined symbol, counted from 1 in the order the file links them. */
  ordinal: number;
}

/** The entry at `p`, which the caller has checked lies in the file. */
export function nlist(d: DataView, p: number, le: boolean, is64: boolean): Nlist {
  const type = d.getUint8(p + 4);
  const desc = d.getUint16(p + 6, le);
  const value = is64 ? d.getBigUint64(p + 8, le) : BigInt(d.getUint32(p + 8, le));
  const t = type & N_TYPE;
  const common = t === N_UNDF && value !== 0n;
  const defined = common || (t !== N_UNDF && t !== N_PBUD);
  const weak = (desc & (defined ? N_WEAK_DEF : N_WEAK_DEF | N_WEAK_REF)) !== 0;
  return {
    strx: d.getUint32(p, le),
    type,
    sect: d.getUint8(p + 5),
    stab: (type & 0xe0) !== 0,
    common,
    defined,
    bind: type & N_EXT ? (weak ? "weak" : "global") : "local",
    addr: defined && !common && t !== N_INDR ? `0x${value.toString(16)}` : null,
    size: common && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null,
    ordinal: defined ? 0 : desc >> 8,
  };
}
