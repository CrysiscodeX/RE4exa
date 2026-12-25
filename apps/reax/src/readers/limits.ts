// Bounds every reader shares. A file can point many records at one long string or one table, so what
// a reader keeps is bounded by the file's size, not by how often the file refers to a part of it.

/** Longest name kept, in bytes (the longest one read.symbol accepts). */
export const NAME_CAP = 4096;
/** Most notes a reader or a result carries, before one that counts the rest. */
export const NOTE_CAP = 50;
const QUOTE_CAP = 200;
/** Allowed on top of the file's size, for names a file legitimately refers to more than once. */
const SLACK = 16 * 1024 * 1024;

/** The bytes a reader may take from a file in all, when its records can overlap. */
export const budget = (size: number) => size + SLACK;

/** A name as quoted inside a note. */
export const quote = (s: string) => (s.length > QUOTE_CAP ? `${s.slice(0, QUOTE_CAP)}...` : s);

const MORE = /^(\d+) more limitations are not shown$/;

/** The first NOTE_CAP notes, then one that counts the others. Lists it has cut can be joined and cut
 * again: the counts add up. */
export function capNotes(notes: Iterable<string>): string[] {
  const kept: string[] = [];
  let more = 0;
  for (const n of notes) {
    const m = MORE.exec(n);
    if (m) more += Number(m[1]);
    else if (kept.length < NOTE_CAP) kept.push(n);
    else more++;
  }
  return [...kept, ...hiddenNote(more)];
}

/** Notes with a prefix. The line that counts the notes already cut keeps its form, so that capNotes
 * still adds it up. */
export const prefixNotes = (prefix: string, notes: readonly string[]) =>
  notes.map((n) => (MORE.test(n) ? n : `${prefix}: ${n}`));

/** The notes a list shows, and how many it says are not shown. */
export function splitNotes(notes: readonly string[]): { shown: string[]; hidden: number } {
  const shown = notes.filter((n) => !MORE.test(n));
  return { shown, hidden: notes.reduce((a, n) => a + Number(MORE.exec(n)?.[1] ?? 0), 0) };
}

/** The line that counts `n` notes not shown, if there are any. */
export const hiddenNote = (n: number) => (n ? [`${n} more limitations are not shown`] : []);

/** Sets a property named by the target file. Plain assignment to "__proto__" would set none. */
export function setOwn<T>(o: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(o, key, { value, enumerable: true, configurable: true, writable: true });
}

/** True when an object in `text` gives one name more than once. `value` is what JSON.parse made of
 * `text`: it keeps the last entry of each name and says nothing. Every pair has one colon outside
 * strings, so there are then more of those than names in `value`. */
export function repeatsName(text: string, value: unknown): boolean {
  let pairs = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) quoted = !quoted;
    else if (quoted && c === 0x5c) i++;
    else if (!quoted && c === 0x3a) pairs++;
  }
  const rest = [value];
  while (rest.length) {
    const v = rest.pop();
    if (typeof v !== "object" || v === null) continue;
    if (Array.isArray(v)) {
      for (const x of v) if (typeof x === "object" && x !== null) rest.push(x);
      continue;
    }
    // on an object of a million names this took half the time of Object.values (Node 24.22)
    const names = Object.keys(v);
    pairs -= names.length;
    for (const name of names) {
      const x = (v as Record<string, unknown>)[name];
      if (typeof x === "object" && x !== null) rest.push(x);
    }
  }
  return pairs > 0;
}

/** What a note calls the type of a parsed JSON value. */
export const jsonKind = (v: unknown): string =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "a list"
      : typeof v === "object"
        ? "an object"
        : typeof v === "string"
          ? "text"
          : `a ${typeof v}`;

/** One past the end of the JSON value that starts at `o`, or -1 when the text ends first (a number the
 * text ends with may be cut, so it has no end either). It counts brackets and does not recurse: a value
 * can be nested as deep as the text is long. */
export function valueEnd(t: string, o: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = o; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (quoted) {
      if (c === 0x5c) i++;
      else if (c === 0x22) {
        quoted = false;
        if (depth === 0) return i + 1;
      }
    } else if (c === 0x22) quoted = true;
    else if (c === 0x7b || c === 0x5b) depth++;
    else if (c === 0x7d || c === 0x5d) {
      // at depth 0 it closes what holds the value: a number, true, false or null ends before it
      if (depth === 0) return i;
      if (--depth === 0) return i + 1;
    } else if (depth === 0 && (c === 0x2c || c <= 0x20)) return i;
  }
  return -1;
}

/** The members of the JSON object at `at`, in the order `t` has them, repeated names included: each
 * name, and where its value starts and ends (valueEnd). It stops at the first thing that cannot be a
 * member, so it also reads the start of a cut or damaged document. */
export function* members(t: string, at: number): Generator<{ name: string; start: number; end: number }> {
  const skipSpace = (i: number) => {
    let j = i;
    while (t.charCodeAt(j) <= 0x20) j++;
    return j;
  };
  if (t[at] !== "{") return;
  for (let i = at; i === at || t[i] === ","; ) {
    const open = skipSpace(i + 1);
    const close = t[open] === '"' ? valueEnd(t, open) : -1;
    const colon = close < 0 ? -1 : skipSpace(close);
    if (t[colon] !== ":") return;
    const raw = t.slice(open, close);
    let name = raw.slice(1, -1);
    if (name.includes("\\")) {
      try {
        name = JSON.parse(raw) as string;
      } catch {
        return;
      }
    }
    const start = skipSpace(colon + 1);
    const end = valueEnd(t, start);
    yield { name, start, end };
    if (end < 0) return;
    i = skipSpace(end);
  }
}

const utf8 = new TextDecoder("utf-8");
const utf16 = new TextDecoder("utf-16le");

/** Reads names from a file: each at most NAME_CAP bytes, all of them together within budget(). Each
 * reader makes its own, one for each architecture of a universal binary. */
export class Names {
  /** Names cut, or left empty, because of a bound. */
  cut = 0;
  readonly #b: Uint8Array;
  #room: number;

  constructor(b: Uint8Array) {
    this.#b = b;
    this.#room = budget(b.length);
  }

  /** The NUL-terminated name at `o`, ending before `end`. */
  at(o: number, end = this.#b.length): string {
    const limit = Math.min(end, this.#b.length);
    const stop = Math.min(limit, o + Math.min(NAME_CAP, this.#room));
    let e = o;
    while (e < stop && this.#b[e] !== 0) e++;
    return this.#take(o, e, e < limit && this.#b[e] !== 0);
  }

  /** The name of `length` bytes at `o`. */
  slice(o: number, length: number): string {
    const n = Math.min(length, NAME_CAP, this.#room);
    return this.#take(o, o + n, n < length);
  }

  /** The UTF-16 name of `length` code units at `o`, which the caller has checked lie in the file. */
  utf16(o: number, length: number): string {
    const n = Math.min(length, NAME_CAP, this.#room);
    this.#room -= n;
    if (n < length) this.cut++;
    return n > 0 ? utf16.decode(this.#b.subarray(o, o + n * 2)) : "";
  }

  /** Text already decoded that goes into one more record: charged again, and cut to `max`. */
  keep(s: string, max = NAME_CAP): string {
    const n = Math.min(s.length, max, this.#room);
    this.#room -= n;
    if (n === s.length) return s;
    this.cut++;
    return s.slice(0, n);
  }

  /** True when nothing more can be kept, so decoding more would be wasted. */
  get spent(): boolean {
    return this.#room <= 0;
  }

  /** The note for the names cut, if any. */
  notes(): string[] {
    return this.cut
      ? [
          `${this.cut} names are cut: a name is kept to ${NAME_CAP} bytes (UTF-16: code units), and the names one reader keeps for one architecture to the file size plus ${SLACK / 1048576} MiB in all`,
        ]
      : [];
  }

  #take(o: number, e: number, cut: boolean): string {
    let end = e;
    if (cut) {
      this.cut++;
      // not in the middle of a character
      while (end > o && (this.#b[end]! & 0xc0) === 0x80) end--;
    }
    this.#room -= Math.max(0, end - o);
    return end > o ? utf8.decode(this.#b.subarray(o, end)) : "";
  }
}
