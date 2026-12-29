// Kuna, the decompiler reax fetches (Noelo-Lab/kuna, Apache-2.0, derived from Ghidra): one program
// without dependencies. `reax engine install kuna` downloads the release named here, checks it against
// the SHA-256 recorded here (the project publishes none), and unpacks it under the reax home, where the
// rea bridge finds it. Its LICENSE and NOTICE are unpacked next to it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import "../errors.ts";

export const KUNA_VERSION = "1.982";
const BASE = `https://github.com/Noelo-Lab/kuna/releases/download/v${KUNA_VERSION}`;

/** Per `${process.platform}-${process.arch}`; the hashes were taken on 2026-12-29. */
export const KUNA_ASSETS: Record<string, { asset: string; sha256: string }> = {
  "darwin-arm64": {
    asset: "macos-arm64.tar.gz",
    sha256: "1caf2fb7d377029416114b4c2cb627db43638d76ccc1b1589d1e75a744fdcb40",
  },
  "darwin-x64": {
    asset: "macos-x86_64.tar.gz",
    sha256: "b324149c17d34a2f227070c84d32b9eb875be94d892446ffcda1cb121b904de9",
  },
  "linux-arm64": {
    asset: "linux-arm64.tar.gz",
    sha256: "c66333cc81436a13b0cc43bbc818048eb48dbfdc9756db3c5da5bbc29cb5abe6",
  },
  "linux-x64": {
    asset: "linux-x86_64-musl.tar.gz",
    sha256: "0ca8bf27a1765af9890621234134ba893a2947913e712ccecfc5954904c22822",
  },
  "win32-x64": {
    asset: "windows-x86_64.zip",
    sha256: "c5a15805d5a64b791e2df31f8e42bfdd4c081b916f91fdbf596128eef9c811ba",
  },
};

const folder = (home: string) => join(home, "engines", `kuna-${KUNA_VERSION}`);

/** The installed Kuna program, or null. */
export function kunaBinary(home: string): string | null {
  const p = join(folder(home), process.platform === "win32" ? "kuna.exe" : "kuna");
  return existsSync(p) ? p : null;
}

export interface KunaInstall {
  path: string;
  version: string;
  reused: boolean;
}

/** `get` is a test seam: the download. */
export async function installKuna(
  home: string,
  get: (url: string) => Promise<Uint8Array> = download,
): Promise<KunaInstall> {
  const have = kunaBinary(home);
  if (have) return { path: have, version: KUNA_VERSION, reused: true };
  const a = KUNA_ASSETS[`${process.platform}-${process.arch}`];
  if (!a)
    throw new CoreError("engine_unavailable", {
      engine: "kuna",
      reason: `Kuna has no build for ${process.platform} on ${process.arch}`,
      remediation: "Use Ghidra instead: set GHIDRA_INSTALL_DIR to an installed Ghidra 12.1",
    });
  const bytes = await get(`${BASE}/kuna-v${KUNA_VERSION}-${a.asset}`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== a.sha256)
    throw new CoreError("engine_failed", {
      engine: "kuna",
      why: `the download is not the recorded file (SHA-256 ${sha256}, expected ${a.sha256}); nothing was installed`,
    });
  const engines = join(home, "engines");
  mkdirSync(engines, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(engines, ".kuna-"));
  try {
    const archive = join(work, a.asset);
    writeFileSync(archive, bytes);
    // tar comes with macOS, Linux and Windows 10 and later, where it also reads zip files
    const r = await runProcess({ program: "tar", args: ["-xf", a.asset], cwd: work });
    if (r.code !== 0)
      throw new CoreError("engine_failed", {
        engine: "kuna",
        why: `tar could not unpack it: ${r.stderr.slice(0, 500)}`,
      });
    renameSync(join(work, `kuna-v${KUNA_VERSION}-${a.asset.replace(/\.(tar\.gz|zip)$/, "")}`), folder(home));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { path: kunaBinary(home)!, version: KUNA_VERSION, reused: false };
}

async function download(url: string): Promise<Uint8Array> {
  let r: Response;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  } catch (e) {
    const cause = (e as { cause?: Error }).cause?.message;
    throw new CoreError("engine_failed", {
      engine: "kuna",
      why: `the download failed: ${(e as Error).message}${cause ? ` (${cause})` : ""}. Behind a proxy, set NODE_USE_ENV_PROXY=1`,
    });
  }
  if (!r.ok) throw new CoreError("engine_failed", { engine: "kuna", why: `the download failed: HTTP ${r.status}` });
  return new Uint8Array(await r.arrayBuffer());
}
