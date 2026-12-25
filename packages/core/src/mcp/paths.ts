// Workspace path guard for the file tools. Resolves symlinks, so a link inside the workspace that
// points outside it is refused, and refuses writes into `.git` (hooks there run later as the person).

import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { CoreError } from "../errors.ts";
import { pathNotFound } from "./suggest.ts";

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

const PROTECTED_WRITE = new Set([".git"]);

/** Case-insensitive, and ignores the trailing dots and spaces Windows drops, so `.GIT` and `.git.` match. */
function isProtected(rel: string): boolean {
  return rel.split(/[\\/]/).some((seg) => PROTECTED_WRITE.has(seg.toLowerCase().replace(/[. ]+$/, "")));
}

/** Workspace-relative paths shown to agents use "/" on every platform, as the probes' locators do. */
export function slashed(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

export function resolveInWorkspace(
  workspace: string,
  p: string,
  opts: { write?: boolean; mustExist?: boolean } = {},
): { abs: string; rel: string } {
  if (typeof p !== "string" || p.length === 0 || p.includes("\u0000"))
    throw new CoreError("bad_request", { path: p, why: "a non-empty path without NUL" });
  const rootLexical = resolve(workspace);
  let root: string;
  try {
    root = realpathSync(rootLexical);
  } catch {
    throw new CoreError("not_found", { workspace });
  }
  const abs = resolve(rootLexical, p);
  if (!inside(rootLexical, abs) && !inside(root, abs)) throw new CoreError("path_outside_workspace", { path: p });
  const relLexical = inside(rootLexical, abs) ? relative(rootLexical, abs) : relative(root, abs);
  if (opts.write && isProtected(relLexical))
    throw new CoreError("path_outside_workspace", { path: p, why: "protected path (.git)" });
  const mustExist = opts.mustExist !== false && !opts.write;
  if (exists(abs, mustExist) || isDanglingLink(abs, mustExist)) {
    if (opts.write && lstatSync(abs).isSymbolicLink())
      throw new CoreError("path_outside_workspace", { path: p, why: "refusing to write through a symlink" });
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new CoreError("path_outside_workspace", { path: p, why: "dangling symlink" });
    }
    if (!inside(root, real))
      throw new CoreError("path_outside_workspace", { path: p, why: "symlink leaves workspace" });
    if (opts.write && isProtected(relative(root, real)))
      throw new CoreError("path_outside_workspace", { path: p, why: "protected path (.git)" });
    return { abs: real, rel: slashed(relative(root, real)) || "." };
  }
  if (mustExist) throw pathNotFound(root, p);
  // New file: the deepest existing ancestor must resolve inside the workspace.
  let anc = dirname(abs);
  while (!existsSync(anc) && anc !== dirname(anc)) anc = dirname(anc);
  const ancReal = realpathSync(anc);
  if (!inside(root, ancReal))
    throw new CoreError("path_outside_workspace", { path: p, why: "parent leaves workspace" });
  const final = resolve(ancReal, relative(anc, abs));
  // A symlinked directory (docs -> .git) must not route a write into .git/hooks.
  if (opts.write && isProtected(relative(root, final)))
    throw new CoreError("path_outside_workspace", { path: p, why: "protected path (.git)" });
  return { abs: final, rel: slashed(relative(root, final)) };
}

/** Whether `find` finds something. It is false for every error of the system, unless the path must exist: then only
 * ENOENT and ENOTDIR mean that there is no such path, and any other error (EACCES in a folder that this user may not
 * enter) is thrown, because it says why the path cannot be read. */
function found(find: () => boolean, mustExist: boolean): boolean {
  try {
    return find();
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (mustExist && code !== "ENOENT" && code !== "ENOTDIR") throw e;
    return false;
  }
}

const exists = (p: string, mustExist: boolean) => found(() => statSync(p) !== undefined, mustExist);

const isDanglingLink = (p: string, mustExist: boolean) => found(() => lstatSync(p).isSymbolicLink(), mustExist);
