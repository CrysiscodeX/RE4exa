// --filter-output: keep only the named parts of a result's data. A path is dot-separated keys; on
// an array a key applies to every element (`slices.arch` is each slice's arch), and a number keeps
// that one element (`slices.0.exports`). Several paths, comma-separated, merge into one pruned copy.
// `page` is always kept, so a filtered page can still be continued.

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** What paths keep of a value: undefined is nothing. A list keeps its length until all paths are merged, so that what
 * two of them keep of one element comes together. */
type Kept = undefined | null | boolean | number | string | Kept[] | { [k: string]: Kept };

function prune(v: Json, segs: string[]): Kept {
  if (segs.length === 0) return v;
  const [h, ...t] = segs as [string, ...string[]];
  if (Array.isArray(v)) {
    if (/^\d+$/.test(h)) {
      const x = Number(h) < v.length ? prune(v[Number(h)]!, t) : undefined;
      return x === undefined ? undefined : v.map((_, i) => (i === Number(h) ? x : undefined));
    }
    const xs = v.map((e) => prune(e, segs));
    return xs.some((x) => x !== undefined) ? xs.map((x) => (x === undefined ? null : x)) : undefined;
  }
  if (v === null || typeof v !== "object" || !Object.hasOwn(v, h)) return undefined;
  const x = prune(v[h]!, t);
  return x === undefined ? undefined : { [h]: x };
}

/** What two paths keep of one value. Where one of them keeps nothing (or null, which a row of the data can be too), it
 * is what the other keeps. */
function merge(a: Kept, b: Kept): Kept {
  if (a === undefined) return b;
  if (b === undefined || b === null) return a;
  if (a === null) return b;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((x, i) => merge(x, b[i]));
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: { [k: string]: Kept } = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
    return out;
  }
  return b;
}

/** The same without the elements of lists that no path keeps. */
function dense(v: Kept): Kept {
  if (Array.isArray(v)) return v.filter((x) => x !== undefined).map(dense);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dense(x)]));
}

/** The data with only `paths` kept, and the paths that matched nothing. */
export function filterOutput(data: unknown, paths: string[]): { data: unknown; unmatched: string[] } {
  const v = JSON.parse(JSON.stringify(data ?? null)) as Json;
  let out: Kept;
  const unmatched: string[] = [];
  const all = [...paths];
  if (v && typeof v === "object" && !Array.isArray(v) && "page" in v && !all.includes("page")) all.push("page");
  for (const p of all) {
    const segs = p.split(".").filter((s) => s !== "");
    if (segs.length === 0) continue;
    const x = prune(v, segs);
    if (x === undefined) {
      if (p !== "page" || paths.includes("page")) unmatched.push(p);
      continue;
    }
    out = merge(out, x);
  }
  return { data: dense(out) ?? {}, unmatched };
}
