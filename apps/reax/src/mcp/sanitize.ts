// Target text inside JSON, made safe one string at a time. Core's envelope() also sanitises, but over
// the whole text it wraps, and its pattern for a tag look-alike takes up to 200 more characters: in
// serialised JSON that reaches into the next strings and removes their < and >. Strings that are
// already clean leave envelope() nothing to change.
import { toUSVString } from "node:util";
import { sanitizeUntrusted } from "@re4exa/core/policy/taint";

/** Every look-alike starts with one of these ASCII characters or a non-ASCII one, and every hidden
 * character sanitizeUntrusted removes is non-ASCII, so a string without them is clean. */
const SUSPECT = /[<&\\\u0080-\uffff]/;
/** Every character a look-alike can start with. */
const TAG_STARTS = /[<\uFF1C\uFE64&\\]/g;
const PASSES = 3;

export interface Sanitised {
  value: unknown;
  /** Tag look-alikes rewritten as [neutralised tag: ...]. */
  tags: number;
  /** Invisible characters removed. */
  hidden: number;
}

/** A copy of a JSON value with every key and string sanitised, and cut at maxString characters. A lone
 * surrogate becomes U+FFFD. */
export function sanitizeJson(v: unknown, maxString = Number.POSITIVE_INFINITY): Sanitised {
  const n = { tags: 0, hidden: 0 };

  function text(raw: string): string {
    let s = raw.length > maxString ? `${raw.slice(0, maxString)} [cut]` : raw;
    if (!SUSPECT.test(s)) return s;
    // removing a hidden character between two lone surrogates would join them into another one
    s = toUSVString(s);
    for (let i = 0; i < PASSES; i++) {
      const r = sanitizeUntrusted(s);
      s = r.text;
      n.tags += r.neutralised;
      n.hidden += r.tagChars + r.bidi + r.zeroWidth;
      if (r.neutralised === 0) return s;
    }
    // rewriting one look-alike can form another (&l&lt;t; becomes &lt;): text built to do that loses
    // every character one can start with
    return sanitizeUntrusted(s).neutralised ? s.replace(TAG_STARTS, "") : s;
  }

  function copy(x: unknown): unknown {
    if (typeof x === "string") return text(x);
    if (Array.isArray(x)) return x.map(copy);
    if (x === null || typeof x !== "object") return x;
    const out = new Map<string, unknown>();
    let same = 1;
    for (const [k, y] of Object.entries(x)) {
      const key = text(k);
      let free = key;
      // two keys that differed only in what text() changes both stay
      while (out.has(free)) free = `${key}#${++same}`;
      out.set(free, copy(y));
    }
    return Object.fromEntries(out);
  }

  return { value: copy(v), ...n };
}
