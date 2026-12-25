// The workspace path guard on a path that the system cannot look up: only one that does not exist is
// path_not_found. (apps/assay/test/mcp-registry.test.ts tests what the guard refuses.)
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveInWorkspace } from "../src/mcp/paths.ts";

const WINDOWS = process.platform === "win32";

/** Calls `body` with a workspace that holds a.txt, and a folder outside it. */
function withFolders(body: (ws: string, outside: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "core-paths-")));
  const [ws, outside] = [join(root, "ws"), join(root, "outside")];
  for (const d of [ws, outside]) mkdirSync(d);
  writeFileSync(join(ws, "a.txt"), "x");
  try {
    body(ws, outside);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a path that does not exist, or lies below a file, is path_not_found", () => {
  withFolders((ws) => {
    assert.deepEqual(resolveInWorkspace(ws, "a.txt"), { abs: join(ws, "a.txt"), rel: "a.txt" });
    for (const path of ["missing.txt", "missing/b.txt", "a.txt/below"])
      assert.throws(() => resolveInWorkspace(ws, path), { code: "path_not_found" }, path);
  });
});

test("for a read, any other refusal is the system's own error; writes and new files keep their answers", {
  skip: WINDOWS ? "Windows needs a right to make links, and has no name too long for it" : false,
}, () => {
  withFolders((ws) => {
    symlinkSync("loop", join(ws, "loop"));
    symlinkSync("missing.txt", join(ws, "dangling"));
    const long = "x".repeat(300);
    for (const [path, code] of [
      ["loop", "ELOOP"],
      ["loop/b.txt", "ELOOP"],
      [long, "ENAMETOOLONG"],
    ] as const) {
      const of = { code, syscall: "stat", path: join(ws, path) };
      assert.throws(() => resolveInWorkspace(ws, path), of);
      assert.throws(() => resolveInWorkspace(ws, path, { mustExist: true }), of);
    }
    const outside = { code: "path_outside_workspace" };
    assert.throws(() => resolveInWorkspace(ws, "dangling"), outside);
    for (const opts of [{ write: true }, { mustExist: false }]) {
      for (const path of ["loop", "dangling"]) assert.throws(() => resolveInWorkspace(ws, path, opts), outside, path);
      assert.deepEqual(resolveInWorkspace(ws, long, opts), { abs: join(ws, long), rel: long });
    }
  });
});

test("what is in a folder that this user may not enter is not absent, and the error names no path outside the workspace", {
  skip: WINDOWS ? "Windows has no mode bits" : process.getuid!() === 0 ? "root may enter anything" : false,
}, () => {
  withFolders((ws, outside) => {
    const closed = [join(ws, "closed"), join(outside, "closed")];
    for (const d of closed) {
      mkdirSync(d);
      writeFileSync(join(d, "f.txt"), "x");
      chmodSync(d, 0);
    }
    symlinkSync(closed[1]!, join(ws, "folder"));
    symlinkSync(join(closed[1]!, "f.txt"), join(ws, "file"));
    try {
      for (const path of ["closed/f.txt", "closed/missing.txt", "folder/f.txt", "file"]) {
        const abs = join(ws, path);
        const message = `EACCES: permission denied, stat '${abs}'`;
        assert.throws(() => resolveInWorkspace(ws, path), { code: "EACCES", path: abs, message });
      }
      for (const opts of [{ write: true }, { mustExist: false }])
        assert.deepEqual(resolveInWorkspace(ws, "closed/new.txt", opts), {
          abs: join(ws, "closed/new.txt"),
          rel: "closed/new.txt",
        });
    } finally {
      for (const d of closed) chmodSync(d, 0o700); // else they could not be removed
    }
  });
});
