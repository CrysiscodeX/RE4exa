// Where a Mach-O program starts: at the file offset LC_MAIN gives or, without that command, at the
// program counter in the thread state that LC_UNIXTHREAD holds. Checked against llvm-objdump --macho
// --private-headers (bench/oracle/machofacts.json).
import type { Region } from "./layout.ts";

const LC_THREAD = 0x4;
const LC_UNIXTHREAD = 0x5;
const LC_MAIN = 0x80000028;
/** Bytes of LC_MAIN: the command and its size, the offset and the stack size. */
const MAIN_SIZE = 24;
/** Most states of one thread command whose flavor is named. */
const FLAVOR_CAP = 16;

const hex = (v: bigint) => `0x${v.toString(16)}`;

/** Which register of a thread state is the program counter, by CPU type and flavor: the flavor's
 * name, the register's index and its bytes (Apple's mach/i386 and mach/arm: thread_status.h has the
 * flavors, _structs.h the registers). */
const PROGRAM_COUNTER: Record<number, Record<number, { name: string; index: number; bytes: 4 | 8 }>> = {
  7: { 1: { name: "i386_THREAD_STATE", index: 10, bytes: 4 } }, // eip
  12: { 1: { name: "ARM_THREAD_STATE", index: 15, bytes: 4 } },
  16777223: { 4: { name: "x86_THREAD_STATE64", index: 16, bytes: 8 } }, // rip
  16777228: { 6: { name: "ARM_THREAD_STATE64", index: 32, bytes: 8 } },
};

export interface Thread {
  /** The flavor of the first FLAVOR_CAP states, in order: its name, or its number where reax does not
   * know it. */
  flavors: string[];
  /** How many states there are. */
  states: number;
  /** The program counter, or null when it could not be read. */
  pc: bigint | null;
  /** What of the command could not be read, and why; null when nothing is missing. */
  unread: string | null;
}

/** The thread command at `o` of a slice, which ends at `end`: any number of states, each a flavor, a
 * count of 32-bit words and that many words. The program counter is the first one found. */
export function threadOf(d: DataView, o: number, end: number, le: boolean): Thread {
  const known = PROGRAM_COUNTER[d.getUint32(4, le)] ?? {};
  const what = d.getUint32(o, le) === LC_THREAD ? "LC_THREAD" : "LC_UNIXTHREAD";
  const nameOf = (flavor: number) => known[flavor]?.name ?? `${flavor}`;
  const flavors: string[] = [];
  let states = 0;
  let pc: bigint | null = null;
  let unread: string | null = null;
  for (let p = o + 8; p + 8 <= end; ) {
    const flavor = d.getUint32(p, le);
    const words = d.getUint32(p + 4, le);
    if (states++ < FLAVOR_CAP) flavors.push(nameOf(flavor));
    p += 8;
    if (words * 4 > end - p) {
      const held = Math.floor((end - p) / 4);
      unread ??= `${what} is cut: its state of flavor ${nameOf(flavor)} has ${words} words, of which it holds ${held}`;
      break;
    }
    const register = known[flavor];
    if (register && pc === null) {
      const at = register.index * register.bytes;
      if (at + register.bytes <= words * 4)
        pc = register.bytes === 8 ? d.getBigUint64(p + at, le) : BigInt(d.getUint32(p + at, le));
      else
        unread ??= `${what} has only ${words} words of flavor ${register.name}, which end before the program counter`;
    }
    p += words * 4;
  }
  if (pc === null)
    unread ??= states
      ? `${what} holds a thread state of flavor ${flavors.join(", ")}, which reax does not know for this CPU`
      : `${what} holds no thread state`;
  return { flavors, states, pc, unread };
}

/** Collects the commands that give the entry point while the load commands of a slice are read. */
export class EntryPoint {
  readonly #d: DataView;
  readonly #le: boolean;
  /** The first LC_MAIN's offset, null when the command is too short for it. */
  #main: bigint | null | undefined;
  #thread: Thread | undefined;
  #mains = 0;
  #threads = 0;

  constructor(d: DataView, le: boolean) {
    this.#d = d;
    this.#le = le;
  }

  /** Takes the load command at `o`, whose bytes end at `end`. */
  command(cmd: number, o: number, end: number): void {
    if (cmd === LC_MAIN && this.#mains++ === 0)
      this.#main = o + MAIN_SIZE <= end ? this.#d.getBigUint64(o + 8, this.#le) : null;
    if (cmd === LC_UNIXTHREAD && this.#threads++ === 0) this.#thread = threadOf(this.#d, o, end, this.#le);
  }

  /** The entry point's address, null when the slice gives none, and a note when that is not all there
   * is to say. LC_MAIN goes before LC_UNIXTHREAD: its offset has its address in the segment that maps
   * it. `base` is where the slice starts in the file. */
  at(segments: readonly Region[], base: number): { entry: string | null; entryNote?: string } {
    let entry: string | null = null;
    const notes: string[] = [];
    if (this.#main !== undefined) {
      if (this.#main === null) notes.push("LC_MAIN is too short to hold the entry point");
      else {
        const at = BigInt(base) + this.#main;
        for (const g of segments)
          if (g.offset !== null && g.addr !== null && at >= BigInt(g.offset) && at < BigInt(g.offset + g.fileSize))
            entry = hex(BigInt(g.addr) + (at - BigInt(g.offset)));
        if (entry === null) notes.push(`no segment holds the offset ${hex(this.#main)} that LC_MAIN gives`);
      }
      if (this.#mains > 1) notes.push(`${this.#mains} LC_MAIN commands, of which the first was read`);
    } else if (this.#thread) {
      const { pc, unread } = this.#thread;
      if (pc !== null) entry = hex(pc);
      if (unread) notes.push(unread);
      if (this.#threads > 1) notes.push(`${this.#threads} LC_UNIXTHREAD commands, of which the first was read`);
    }
    if (!notes.length) return { entry };
    return { entry, entryNote: `${entry === null ? "the entry point is not known: " : ""}${notes.join("; ")}` };
  }
}
