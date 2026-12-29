// The engines reax fetches on request: programs without dependencies that rea uses when it finds them.
// `reax engine install <name>` downloads the release named here, checks it against the SHA-256 recorded
// here and unpacks it, with its licence, under the reax home; reaEnv (rea.ts) tells rea where it is.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import "../errors.ts";

interface Engine {
  version: string;
  /** What it is for, its project and its licence. */
  about: string;
  url: string;
  /** The program that shows it is installed, inside its folder and without .exe. */
  program: string;
  /** rea's setting for it, and whether that takes the program or the program's folder. */
  env: string;
  envIs: "program" | "folder";
  /** Per `${process.platform}-${process.arch}`: the file, and the one folder it unpacks to. */
  assets: Record<string, { file: string; folder: string; sha256: string }>;
}

const kuna = (system: string, type: string, sha256: string) => ({
  file: `kuna-v1.982-${system}.${type}`,
  folder: `kuna-v1.982-${system}`,
  sha256,
});
const wabt = (system: string, sha256: string) => ({
  file: `wabt-1.0.42-${system}.tar.gz`,
  folder: "wabt-1.0.42",
  sha256,
});

export const ENGINES: Record<string, Engine> = {
  // the project publishes no checksums: these were taken from its release on 2026-12-29
  kuna: {
    version: "1.982",
    about: "decompiler for native programs (Noelo-Lab/kuna, Apache-2.0, derived from Ghidra)",
    url: "https://github.com/Noelo-Lab/kuna/releases/download/v1.982",
    program: "kuna",
    env: "REA_KUNA_COMMAND",
    envIs: "program",
    assets: {
      "darwin-arm64": kuna("macos-arm64", "tar.gz", "1caf2fb7d377029416114b4c2cb627db43638d76ccc1b1589d1e75a744fdcb40"),
      "darwin-x64": kuna("macos-x86_64", "tar.gz", "b324149c17d34a2f227070c84d32b9eb875be94d892446ffcda1cb121b904de9"),
      "linux-arm64": kuna("linux-arm64", "tar.gz", "c66333cc81436a13b0cc43bbc818048eb48dbfdc9756db3c5da5bbc29cb5abe6"),
      "linux-x64": kuna(
        "linux-x86_64-musl",
        "tar.gz",
        "0ca8bf27a1765af9890621234134ba893a2947913e712ccecfc5954904c22822",
      ),
      "win32-x64": kuna("windows-x86_64", "zip", "c5a15805d5a64b791e2df31f8e42bfdd4c081b916f91fdbf596128eef9c811ba"),
    },
  },
  // the same checksums as the project publishes; it has no build for Macs with an Intel chip
  wabt: {
    version: "1.0.42",
    about: "WebAssembly tools (WebAssembly/wabt, Apache-2.0)",
    url: "https://github.com/WebAssembly/wabt/releases/download/1.0.42",
    program: "bin/wasm2wat",
    env: "REA_WABT_BIN_DIRECTORY",
    envIs: "folder",
    assets: {
      "darwin-arm64": wabt("macos-arm64", "3f654779b436c628db3ca4323c51538815f5fbc887a6d5f3bb1c18d36281e240"),
      "linux-arm64": wabt("linux-arm64", "a7632c1cc66f70886441842ecf5a2ffa91a98c79e026059458451234ad013ea8"),
      "linux-x64": wabt("linux-x64", "84895407a6bbb80e918f33b16b2fb2206021c150b6bc9ff6f761263a745ab131"),
      "win32-x64": wabt("windows-x64", "62f1eb2b51aa57cf0f0b8ba333bf2c72a049930aa9c5de01dcad271c4fe48c88"),
    },
  },
};

const folder = (home: string, name: string) => join(home, "engines", `${name}-${ENGINES[name]!.version}`);

const program = (e: Engine) => `${e.program}${process.platform === "win32" ? ".exe" : ""}`;

/** The installed engine's program, or null. */
export function engineProgram(home: string, name: string): string | null {
  const e = ENGINES[name];
  if (!e) return null;
  const p = join(folder(home, name), program(e));
  return existsSync(p) ? p : null;
}

/** rea's settings for the engines installed under this home. */
export function engineEnv(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, e] of Object.entries(ENGINES)) {
    const p = engineProgram(home, name);
    if (p) out[e.env] = e.envIs === "program" ? p : join(p, "..");
  }
  return out;
}

export interface Installed {
  engine: string;
  about: string;
  path: string;
  version: string;
  reused: boolean;
}

/** `get` is a test seam: the download. */
export async function installEngine(
  home: string,
  name: string,
  get: (url: string) => Promise<Uint8Array> = download,
): Promise<Installed> {
  const e = Object.hasOwn(ENGINES, name) ? ENGINES[name]! : undefined;
  if (!e) throw new CoreError("bad_request", { field: "engine", why: `one of ${Object.keys(ENGINES).join(", ")}` });
  const done = (path: string, reused: boolean) => ({ engine: name, about: e.about, path, version: e.version, reused });
  const have = engineProgram(home, name);
  if (have) return done(have, true);
  const a = e.assets[`${process.platform}-${process.arch}`];
  if (!a)
    throw new CoreError("engine_unavailable", {
      engine: name,
      reason: `${name} has no build for ${process.platform} on ${process.arch}`,
      remediation: `Build it from its source and set ${e.env}`,
    });
  const failed = (why: string) => new CoreError("engine_install_failed", { engine: name, why });
  const bytes = await get(`${e.url}/${a.file}`).catch((x: Error) => {
    throw failed(`the download failed: ${x.message}. Behind a proxy, set NODE_USE_ENV_PROXY=1`);
  });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== a.sha256) throw failed(`the download is not the recorded file (SHA-256 ${sha256}, not ${a.sha256})`);
  const engines = join(home, "engines");
  mkdirSync(engines, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(engines, ".new-"));
  try {
    writeFileSync(join(work, a.file), bytes);
    // Windows' own tar also reads zip files; a tar from Git earlier on the PATH does not
    const tar =
      process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const r = await runProcess({ program: tar, args: ["-xf", a.file], cwd: work });
    if (r.code !== 0) throw failed(`tar could not unpack it: ${r.stderr.slice(0, 500)}`);
    // another install can have finished meanwhile; a folder without its program is what an interrupted removal left
    const now = engineProgram(home, name);
    if (now) return done(now, true);
    const unpacked = join(work, a.folder);
    if (!existsSync(join(unpacked, program(e)))) throw failed(`${e.program} is not in the unpacked release`);
    try {
      rmSync(folder(home, name), { recursive: true, force: true });
      renameSync(unpacked, folder(home, name));
    } catch (x) {
      const other = engineProgram(home, name);
      if (other) return done(other, true);
      throw failed(`it could not be put in place: ${(x as Error).message}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return done(join(folder(home, name), program(e)), false);
}

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { signal: AbortSignal.timeout(300_000) }).catch((e: Error & { cause?: Error }) => {
    throw new Error(e.cause?.message ? `${e.message} (${e.cause.message})` : e.message);
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
