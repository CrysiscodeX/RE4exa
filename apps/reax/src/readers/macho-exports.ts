// The names that the exports trie of a Mach-O file has and its symbol table does not. Programs are published with a
// symbol table that was cut down: what they export is then named only by the trie, which inventory.native lists. Checked
// against llvm-objdump --exports-trie and llvm-nm.
import { budget, NAME_CAP, Names } from "./limits.ts";

const NOT_WHOLE = "the exports trie was not read to its end, so names that only it has may be missing here";

/** The bytes of a slice's exports trie; null when it has none, undefined when they are not all there. */
function trieOf(b: Uint8Array, le: boolean, is64: boolean): Uint8Array | null | undefined {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ncmds = d.getUint32(16, le);
  let trie: Uint8Array | null = null;
  let o = is64 ? 32 : 28;
  for (let i = 0; i < ncmds && o + 8 <= b.length; i++) {
    const cmd = d.getUint32(o, le);
    const cmdsize = d.getUint32(o + 4, le);
    if (cmdsize < 8) break;
    // where the command says it: LC_DYLD_EXPORTS_TRIE, or LC_DYLD_INFO and LC_DYLD_INFO_ONLY
    const field = cmd === 0x80000033 ? 8 : cmd === 0x22 || cmd === 0x80000022 ? 40 : 0;
    if (field) {
      if (cmdsize < field + 8 || o + field + 8 > b.length) return undefined;
      const at = d.getUint32(o + field, le);
      const size = d.getUint32(o + field + 4, le);
      // of two tries neither is read
      if (size && (trie || at + size > b.length)) return undefined;
      if (size) trie = b.subarray(at, at + size);
    }
    o += cmdsize;
  }
  return trie;
}

/** Calls `visit` with each name of an exports trie, cut and decoded as the names of a symbol table are, until they have
 * `bytes` bytes in all. False when that is not the whole trie.
 *
 * A node is the size of what the trie says of the name that ends there (0 when none does), that, the number of edges, and
 * for each edge the bytes it adds to the name, a 0, and where the next node is. A second edge to a node ends the walk, so
 * the time is that of the trie's size: edges whose bytes end at the same 0 lead to the same node, all others lie apart. */
function eachName(trie: Uint8Array, bytes: number, visit: (name: string) => void): boolean {
  const seen = new Uint8Array(trie.length);
  let room = bytes;
  let p = 0;
  /** The number at `p`; NaN when it does not end. */
  const number = () => {
    let v = 0;
    for (let i = 0; i < 10 && p < trie.length; i++) {
      const x = trie[p++]!;
      v += (x & 0x7f) * 2 ** (7 * i);
      if (x < 0x80) return v;
    }
    return Number.NaN;
  };
  /** The name so far: what is kept of one, and a byte more, which tells whether it is cut inside a character. */
  const name = new Uint8Array(NAME_CAP + 1);
  let length = 0;
  /** For each node with edges not followed yet: where the next one is, how many there are, and how long its name is. */
  const open: number[] = [];
  for (let node = 0; ; ) {
    if (!(node < trie.length) || seen[node]) return false;
    seen[node] = 1;
    p = node;
    const info = number();
    if (info > 0) {
      room -= Math.min(length, NAME_CAP);
      if (room < 0) return false;
      visit(new Names(name).slice(0, length));
    }
    p += info;
    if (!(p < trie.length)) return false;
    let edges = trie[p++]!;
    if (edges === 0) {
      if (!open.length) return true;
      length = open.pop()!;
      edges = open.pop()!;
      p = open.pop()!;
    }
    const before = length;
    for (; p < trie.length && trie[p] !== 0; p++) {
      if (length < name.length) name[length] = trie[p]!;
      length++;
    }
    p++;
    node = number();
    if (edges > 1) open.push(p, edges - 1, before);
  }
}

/** What to say of the exports trie of a Mach-O slice, whose bytes are `b`, beside a list of `symbols` that was made from
 * its symbol table: nothing when they have every name of the trie. `whole` is the size of the file: the names of all its
 * slices are read within the bound for one file, each slice's in the part that it has of the file. */
export function onlyExported(
  b: Uint8Array,
  le: boolean,
  is64: boolean,
  whole: number,
  symbols: readonly { name: string }[],
): string[] {
  const trie = trieOf(b, le, is64);
  if (trie === null) return [];
  if (!trie) return [NOT_WHOLE];
  const listed = new Set<string>();
  for (const x of symbols) listed.add(x.name);
  let only = 0;
  const read = eachName(trie, budget(whole) * (b.length / whole), (name) => {
    if (!listed.has(name)) only++;
  });
  if (!read) return [NOT_WHOLE];
  return only
    ? [
        `${only} exported names are only in the exports trie and are not listed here: inventory.native lists exported names, up to 5000 with limit`,
      ]
    : [];
}
