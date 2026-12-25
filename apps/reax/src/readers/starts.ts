// Where functions start by what a PE file gives without sizes: its entry point, its TLS callbacks, and the Control Flow
// Guard and SafeSEH tables of its load configuration. The first two are checked against LLVM's reading of the committed
// Windows files (bench/oracle/symbols.json); none of these has one of the two tables, so test/pe-starts.test.ts builds
// files that do. And how much of an ELF file's code the functions that its tables list cover.
import { hasAddress, type LayoutSlice, rangeFinder } from "./layout.ts";
import { peSecurity } from "./peconfig.ts";
import type { R } from "./symbols.ts";

/** Most callbacks read from a TLS directory's list. */
const CALLBACK_CAP = 4096;

/** Calls `add` for each start that these tables give, with the name of its table, and returns what of the tables was not
 * read or not listed. `dir` gives a data directory, and `room` is how many entries of the tables of the load
 * configuration are read. The tables of places inside functions, for exception handling and for longjmp, are no part of
 * this. */
export function peStarts(
  r: R,
  s: LayoutSlice,
  dir: (i: number) => { rva: number; size: number },
  room: number,
  add: (rva: number, source: string) => void,
): string[] {
  const unread: string[] = [];
  const opt = r.u32(0x3c) + 24;
  const plus = r.u16(opt) === 0x20b;
  const base = BigInt(s.imageBase ?? "0x0");
  const sections = s.sections.map((x) => ({ x, start: Number(BigInt(x.addr!) - base) }));
  const sectionAt = rangeFinder(
    sections.map(({ x, start }) => ({ start, end: start + Math.max(x.size, x.fileSize), runs: x.perms?.[2] === "x" })),
  );
  const bytesAt = rangeFinder(
    sections.flatMap(({ x, start }) => (x.offset === null ? [] : [{ start, end: start + x.fileSize, at: x.offset }])),
  );
  /** The file offset of an RVA, and how many bytes its section has in the file from there; null when it has none. */
  const find = (rva: number) => {
    const x = bytesAt(rva);
    const o = x ? x.at + rva - x.start : 0;
    return x && o < r.b.length ? { o, room: Math.min(x.end - rva, r.b.length - o) } : null;
  };
  const nowhere = "maps to no section's bytes in the file and could not be read";
  /** Reads a directory's structure of `size` bytes, or as many as its own first word says when that is less. */
  const directory = (i: number, what: string, size: number, sized: boolean): number | null => {
    const { rva, size: listed } = dir(i);
    if (!rva && !listed) return null;
    const at = rva ? find(rva) : null;
    const need = at && at.room >= 4 && sized ? Math.min(r.u32(at.o), size) : size;
    if (at && at.room >= Math.max(need, 4)) return at.o;
    const how = at ? "runs past its section's bytes in the file, so what it gives was not read" : nowhere;
    unread.push(`the ${what} (${listed} bytes at RVA 0x${rva.toString(16)}) ${how}`);
    return null;
  };
  /** Lists `n` entries, whose RVAs `rvaAt` gives; those in no code section are counted. */
  const list = (n: number, source: string, what: string, rvaAt: (i: number) => number) => {
    let stray = 0;
    for (let i = 0; i < n; i++) {
      const rva = rvaAt(i);
      if (sectionAt(rva)?.runs) add(rva, source);
      else stray++;
    }
    if (stray) unread.push(`${stray} entries of the ${what} are in no code section of the image and are not listed`);
  };

  const entry = r.u32(opt + 16);
  const first = entry ? sectionAt(entry) : null; // that of a packed file may be outside every section
  if (first?.runs) add(entry, "entry");
  else if (first)
    unread.push(`the entry point (RVA 0x${entry.toString(16)}) is in no code section of the image and is not listed`);

  const word = plus ? 8 : 4;
  const wordAt = (o: number) => (plus ? r.u64(o) : BigInt(r.u32(o)));
  const rvaOf = (address: bigint) => Number(address - base);
  const tls = directory(9, "TLS directory", plus ? 40 : 24, false);
  const callbacks = tls === null ? 0n : wordAt(tls + 3 * word);
  if (callbacks !== 0n) {
    const what = "TLS callback list";
    const at = find(rvaOf(callbacks));
    if (at) {
      const words = Math.floor(at.room / word);
      let n = 0;
      while (n < words && n < CALLBACK_CAP && wordAt(at.o + n * word) !== 0n) n++;
      list(n, "tls", what, (i) => rvaOf(wordAt(at.o + i * word)));
      if (n === words) unread.push(`the ${what} has no 0 at its end in its section's bytes in the file: ${n} read`);
      else if (n === CALLBACK_CAP && wordAt(at.o + n * word) !== 0n)
        unread.push(`the ${what} is longer than ${n} callbacks; the rest was not read`);
    } else unread.push(`the ${what} (at address 0x${callbacks.toString(16)}) ${nowhere}`);
  }

  const read = directory(10, "load configuration", plus ? 0x94 : 0x5c, true);
  const config = read === null ? null : peSecurity(r.b, s).loadConfig;
  const table = (source: string, what: string, name: string, counted: string, step: number) => {
    const count = BigInt(config?.fields[counted] ?? 0);
    if (count === 0n) return;
    const address = BigInt(config?.fields[name] ?? 0);
    const at = find(rvaOf(address));
    if (!at) {
      unread.push(`the ${what} (${count} entries at address 0x${address.toString(16)}) ${nowhere}`);
      return;
    }
    const here = Math.floor(at.room / step);
    const n = Math.min(Number(count), here, room);
    room -= n;
    list(n, source, what, (i) => r.u32(at.o + i * step));
    if (n < count)
      unread.push(
        n === here
          ? `the ${what} (${count} entries) runs past its section's bytes in the file; ${n} entries read, the rest could not be`
          : `the ${what} has ${count} entries; the first ${n} were read`,
      );
  };
  const stride = 4 + (config?.guardCFFunctionStride ?? 0);
  table("guard-cf", "Control Flow Guard function table", "GuardCFFunctionTable", "GuardCFFunctionCount", stride);
  if (!plus) table("safeseh", "SafeSEH handler table", "SEHandlerTable", "SEHandlerCount", 4);
  return unread;
}

interface Range {
  start: bigint;
  end: bigint;
}

/** The range of `size` bytes at an address. */
const range = (addr: string, size: number): Range => ({ start: BigInt(addr), end: BigInt(addr) + BigInt(size) });

/** What to say of an ELF file, no object file, when the functions listed, which are in address order, cover less than
 * half of the bytes of its code: its executable sections or, in a file without section headers, its executable
 * segments. The share is that of the functions whose size is known, and says so when one of them has none. */
export function littleCovered(s: LayoutSlice, listed: readonly { addr: string; size: number | null }[]): string[] {
  const loaded = s.sections.length ? s.sections.filter(hasAddress) : s.segments.filter((g) => g.kind === "PT_LOAD");
  const code: Range[] = [];
  for (const x of loaded
    .flatMap((r) => (r.addr !== null && r.perms?.[2] === "x" && r.size > 0 ? [range(r.addr, r.size)] : []))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))) {
    const last = code.at(-1);
    if (!last || x.start > last.end) code.push(x);
    else if (x.end > last.end) last.end = x.end;
  }
  const total = code.reduce((n, x) => n + (x.end - x.start), 0n);
  let covered = 0n;
  /** Where the functions looked at so far end, and the first part of the code that ends after it. */
  let done = 0n;
  let i = 0;
  for (const f of listed) {
    if (!f.size) continue;
    let { start, end } = range(f.addr, f.size);
    if (start < done) start = done;
    if (end <= start) continue;
    done = end;
    while (i < code.length && code[i]!.end <= start) i++;
    for (; i < code.length && code[i]!.start < end; i++) {
      const x = code[i]!;
      if (start < x.start) start = x.start;
      if (end <= x.end) {
        covered += end - start;
        break;
      }
      covered += x.end - start;
    }
  }
  if (covered * 2n >= total) return [];
  const share = ((Number(covered) / Number(total)) * 100).toFixed(1);
  const [which, others] = listed.some((f) => f.size === null)
    ? ["listed whose size is known", "functions that are not listed"]
    : ["listed", "the others"];
  return [
    `the functions ${which} cover ${share === "0.0" ? "less than 0.1" : share} % of the code; the tables read here do not say where ${others} start`,
  ];
}
