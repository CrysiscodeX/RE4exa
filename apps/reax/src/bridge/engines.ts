// The engines reax fetches on request: programs without dependencies that rea uses when it finds them.
// `reax engine install <name>` downloads the release named here, checks it against the SHA-256 recorded
// here and unpacks it under the reax home; reaEnv (rea.ts) tells rea where it is.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import "../errors.ts";

interface Engine {
  version: string;
  /** What it is for, its project and its licence. */
  about: string;
  url: string;
  /** The program (a name without an extension gets .exe on Windows) or Java archive that shows it is installed, inside its folder. */
  program: string;
  /** rea's setting for it, and whether that takes the program or the program's folder. */
  env: string;
  envIs: "program" | "folder";
  /** What to do on a system for which there is nothing to install. */
  otherwise?: string;
  /** What else the user needs for it. */
  needs?: string;
  /** Files reax adds, executable: name and content. */
  adds?: Record<string, string>;
  /** Per `${process.platform}-${process.arch}`: the file, and the one folder it unpacks to, if it has one. A Java
   * archive is not unpacked. */
  assets: Record<string, { file: string; folder?: string; sha256: string }>;
}

const kuna = (system: string, sha256: string) => ({
  file: `kuna-v1.1000-${system}.tar.gz`,
  folder: `kuna-v1.1000-${system}`,
  sha256,
});
const wabt = (system: string, sha256: string) => ({
  file: `wabt-1.0.42-${system}.tar.gz`,
  folder: "wabt-1.0.42",
  sha256,
});

const JADX = {
  file: "jadx-headless-mcp-0.8.0-all.jar",
  sha256: "4b9a01c23845c123c217840182d2b5f2c26a7ca20dec3d08810b310fc80a2372",
};

const yara = (file: string, sha256: string) => ({ file: `yara-x-v1.16.0-${file}`, sha256 });

const APKTOOL = {
  file: "apktool_3.0.3.jar",
  sha256: "dbf930b076c6b9be08d57c449cacefc3bdd6b71ebd59b3066fc0e1f5b14f9423",
};
// the settings of the project's own wrapper script: without them Java refuses some apps' archives
const APKTOOL_JAVA =
  "-Xmx1024M -Djava.awt.headless=true -Duser.language=en -Dfile.encoding=UTF8 -Djdk.util.zip.disableZip64ExtraFieldValidation=true -Djdk.nio.zipfs.allowDotZipEntry=true";

export const ENGINES: Record<string, Engine> = {
  // the release that rea 7.2.0 names as verified. The project publishes no checksums: these were taken from it on
  // 2026-12-29
  kuna: {
    version: "1.1000",
    about: "decompiler for native programs (Noelo-Lab/kuna, Apache-2.0, derived from Ghidra)",
    url: "https://github.com/Noelo-Lab/kuna/releases/download/v1.1000",
    program: "kuna",
    env: "REA_KUNA_COMMAND",
    envIs: "program",
    ...(process.platform === "darwin"
      ? { needs: "Apple's command line tools (xcode-select --install), with which rea builds a helper once" }
      : {}),
    // Kuna has a build for Windows, but rea refuses to run it there
    otherwise:
      "rea runs Kuna only on Linux and macOS. On Windows use reax inside WSL2, or install a JDK 25 or newer and Ghidra 12.2 or newer, and set GHIDRA_INSTALL_DIR to Ghidra's folder",
    assets: {
      "darwin-arm64": kuna("macos-arm64", "e88eaa860d69706a6d9c2ef28af227424335667397cca55285c9969f58620133"),
      "darwin-x64": kuna("macos-x86_64", "91c26c3a1a0c5fcf7806d5847759c5062fffdc634fbc357a71a89cea352e4f23"),
      "linux-arm64": kuna("linux-arm64", "7e530c360cf4ecd529c8879b2dbcdca40201e18fdcc2002ae5ac8cf172fe16b5"),
      "linux-x64": kuna("linux-x86_64-musl", "df4f6b4aca44f3628fed3f539109f90b332ebc1bd4427af7fea5f10a82aed830"),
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
  // the file and the checksum that rea 7.2.0 names; one file for every system
  jadx: {
    version: "0.8.0",
    about: "decompiler for Android apps (1013503897/jadx-headless-mcp, with JADX inside; Apache-2.0)",
    url: "https://github.com/1013503897/jadx-headless-mcp/releases/download/v0.8.0",
    program: JADX.file,
    env: "REA_JADX_MCP_JAR",
    envIs: "program",
    needs: "a full JDK, version 17 or newer, on the PATH or in JAVA_HOME; reax does not install Java",
    assets: { "darwin-arm64": JADX, "darwin-x64": JADX, "linux-arm64": JADX, "linux-x64": JADX, "win32-x64": JADX },
  },
  // the same file at GitHub and at the project's Bitbucket page, 2026-12-29. rea wants a command, so reax adds one
  apktool: {
    version: "3.0.3",
    about: "Android resources and manifest (iBotPeaches/Apktool, Apache-2.0)",
    url: "https://github.com/iBotPeaches/Apktool/releases/download/v3.0.3",
    program: process.platform === "win32" ? "apktool.bat" : "apktool",
    env: "REA_APKTOOL_COMMAND",
    envIs: "program",
    needs: "Java, version 8 or newer, on the PATH or in JAVA_HOME; reax does not install it",
    adds:
      process.platform === "win32"
        ? {
            "apktool.bat": [
              "@echo off",
              "setlocal",
              'set "java=java.exe"',
              'if defined JAVA_HOME set "java=%JAVA_HOME%\\bin\\java.exe"',
              `"%java%" ${APKTOOL_JAVA} -jar "%~dp0${APKTOOL.file}" %*`,
              "",
            ].join("\r\n"),
          }
        : {
            apktool: `#!/bin/sh\nexec "\${JAVA_HOME:+$JAVA_HOME/bin/}java" ${APKTOOL_JAVA} -jar "$(dirname "$0")/${APKTOOL.file}" "$@"\n`,
          },
    assets: {
      "darwin-arm64": APKTOOL,
      "darwin-x64": APKTOOL,
      "linux-arm64": APKTOOL,
      "linux-x64": APKTOOL,
      "win32-x64": APKTOOL,
    },
  },
  // the project publishes no checksums: these were taken from the release on 2026-12-29
  yara: {
    version: "1.16.0",
    about: "scans files for patterns, with rules you give it (VirusTotal/yara-x, BSD-3-Clause)",
    url: "https://github.com/VirusTotal/yara-x/releases/download/v1.16.0",
    program: "yr",
    env: "REA_YARA_COMMAND",
    envIs: "program",
    assets: {
      "darwin-arm64": yara(
        "aarch64-apple-darwin.gz",
        "802b43a9dbdc0f2b6ea01d66f9269ff89f6d47a3bc175dfa3e0960b967ad445e",
      ),
      "darwin-x64": yara("x86_64-apple-darwin.gz", "a6c7773eb123cd33682d2921fc3ffeaa253241da661f03477cf0f296d61ec402"),
      "linux-arm64": yara(
        "aarch64-unknown-linux-gnu.gz",
        "cf1f9c4e04964492870b94e1dc6196a771ff118e2cf2a37198f535c55bf122a2",
      ),
      "linux-x64": yara(
        "x86_64-unknown-linux-gnu.gz",
        "fcbf94231fc4d563a4f80c7c384499b6ab75894851308894071a0a319f9801a2",
      ),
      "win32-x64": yara(
        "x86_64-pc-windows-msvc.zip",
        "3e688c655335211f76e3d83e60e37dd871ec3feba9e6ba1bbce29efce0b372b5",
      ),
    },
  },
  // the version rea 7.2.0 names as verified; the file matches the SHA-512 in the npm registry
  wakaru: {
    version: "1.14.0",
    about: "makes packed JavaScript readable again (pionxzh/wakaru, Apache-2.0)",
    url: "https://registry.npmjs.org/@wakaru/cli-linux-x64/-",
    program: "wakaru",
    env: "REA_WAKARU_COMMAND",
    envIs: "program",
    otherwise: "rea runs Wakaru only on Linux with an Intel or AMD processor; on Windows use reax inside WSL2",
    assets: {
      "linux-x64": {
        file: "cli-linux-x64-1.14.0.tgz",
        folder: "package",
        sha256: "a694af34fde8e134f345f18056e468d5cb0af3521f51848e0d1165e476287782",
      },
    },
  },
};

const folder = (home: string, name: string) => join(home, "engines", `${name}-${ENGINES[name]!.version}`);

const program = (e: Engine) => (process.platform === "win32" && !extname(e.program) ? `${e.program}.exe` : e.program);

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
  needs?: string;
}

/** `get` is a test seam: the download. */
export async function installEngine(
  home: string,
  name: string,
  get: (url: string) => Promise<Uint8Array> = download,
): Promise<Installed> {
  const e = Object.hasOwn(ENGINES, name) ? ENGINES[name]! : undefined;
  if (!e) throw new CoreError("bad_request", { field: "engine", why: `one of ${Object.keys(ENGINES).join(", ")}` });
  const done = (path: string, reused: boolean) => ({
    engine: name,
    about: e.about,
    path,
    version: e.version,
    reused,
    ...(e.needs ? { needs: e.needs } : {}),
  });
  const have = engineProgram(home, name);
  if (have) return done(have, true);
  const a = e.assets[`${process.platform}-${process.arch}`];
  if (!a)
    throw new CoreError("engine_unavailable", {
      engine: name,
      reason: `there is no ${name} to install for ${process.platform} on ${process.arch}`,
      remediation: e.otherwise ?? `Build it from its source and set ${e.env}`,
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
    const unpacked = join(work, a.folder ?? "file");
    if (!a.folder) mkdirSync(unpacked);
    const at = a.folder ? work : unpacked;
    writeFileSync(join(at, a.file), bytes);
    if (!a.file.endsWith(".jar")) {
      await unpack(at, a.file, failed);
      rmSync(join(at, a.file));
    }
    for (const [file, text] of Object.entries(e.adds ?? {})) writeFileSync(join(unpacked, file), text, { mode: 0o755 });
    // another install can have finished meanwhile; a folder without its program is what an interrupted removal left
    const now = engineProgram(home, name);
    if (now) return done(now, true);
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

async function unpack(dir: string, file: string, failed: (why: string) => CoreError): Promise<void> {
  // on Windows its own tar, whichever other one is earlier on the PATH
  const tar =
    process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const r = await runProcess({ program: tar, args: ["-xf", file], cwd: dir });
  if (r.code !== 0) throw failed(`tar could not unpack it: ${r.stderr.slice(0, 500)}`);
}

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { signal: AbortSignal.timeout(300_000) }).catch((e: Error & { cause?: Error }) => {
    throw new Error(e.cause?.message ? `${e.message} (${e.cause.message})` : e.message);
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
