# Bringing everything together (from 2026-12-29)

The user's instruction: take the missing features and tools from the open source projects and merge them
into reax, so that reax can use all of it; reconfigure and redesign the features and tools after that
(D-75, D-76). Until then the project's own rules in `CLAUDE.md` are suspended.

## How each part is merged

| Part | Licence | How | State |
|---|---|---|---|
| rea 7.2.0 (`rea-agents` on npm) | MIT | an optional npm dependency, run as its own process; `rea.tools` finds one of its 288 tools, `rea.call` runs it | in |
| leanrea (commit 09ba4aa) | MIT | its guide is copied to `apps/reax/skills/leanrea/` with its licence; `guide.read` returns it | in |
| Kuna 1.1000 (decompiler, derived from Ghidra) | Apache-2.0 | `reax engine install kuna` downloads the pinned release, checks its SHA-256 and keeps it in the reax home; rea finds it there | in, on Linux and the Mac: rea refuses to run Kuna on Windows, where Ghidra or WSL2 is the way |
| WABT 1.0.42 (WebAssembly tools) | Apache-2.0 | `reax engine install wabt`, the same way; no build for Intel Macs | in |
| JADX (Android; jadx-headless-mcp 0.8.0, the file rea names) | Apache-2.0 | `reax engine install jadx`, the same way; needs a JDK 17 or newer, which reax does not install | in |
| Apktool 3.0.3 (Android texts and manifest) | Apache-2.0 | `reax engine install apktool`, the same way; rea wants a command, so reax adds a small one beside the Java archive; needs Java 8 or newer | in |
| YARA-X 1.16.0 (finds patterns, with the user's rules) | BSD-3-Clause | `reax engine install yara`, the same way | in |
| Wakaru 1.14.0 (packed JavaScript) | Apache-2.0 | `reax engine install wakaru`, from the npm registry; rea runs it only on Linux with an Intel or AMD processor | in, there |
| Unblob 26.6.4, Binwalk 3.1.0 (firmware) | MIT | the user installs them and sets `REA_UNBLOB_COMMAND`, `REA_BINWALK_COMMAND`; no ready-made programs to download; Linux only | works through rea on small images made for it, by hand; not in CI |
| TShark 4.2.2 (network captures) | GPL-2.0-or-later | a separate program the user installs; rea finds it on the PATH | works through rea on a small capture made for it, by hand; not in CI |
| Ghidra (second decompiler) | Apache-2.0 | already passed on: set `GHIDRA_INSTALL_DIR` | works through rea, not tried here |
| Rizin, GDB, sigrok | LGPL, GPL | separate programs the user installs; rea calls them; never linked or copied (Rizin has a download, but it is 137 MB) | not tried here |
| Frida, Android devices | wxWindows, Apache-2.0 | through rea; needs a device or a running program | not tried here; Frida also needs its install script, which `npm ci --ignore-scripts` skips |
| IDA, Hopper, JEB | commercial | through rea, with the user's own licence | not tried here |

In Assay the agent has the same three as `assay_rea_tools`, `assay_rea_call` and `assay_guide_read`. Assay asks the
person before each `assay_rea_call`, and marks the answer as untrusted. The answer is not stored as evidence yet, so a
claim that rests on it cannot cite it or be checked again.

## What was tried (Linux, x86-64, 2026-12-29)

Through `reax op`, on files whose content was known: a SQLite database, a .NET library, a zip archive
(listed and unpacked), an Electron app (version, message channel and web address found), and a stripped C
program (its functions listed, one decompiled; the code has the source's length check, loop and
remainder). CI runs the bridge's tests on Linux, Windows and the Mac, and
since the review installs each engine there is for the machine and gets one answer that needs it. On 2026-12-29 also an
Android app written for this (`test/fixtures/android`): name, version, permission, address and the code of its methods
came back, equal to the source but for the names of local variables, which an app does not keep. Its texts in two languages came back through Apktool.
Also: a YARA rule found its text at every place in a file, a small webpack bundle was split into its modules, a tar
archive inside a firmware image was unpacked and a gzip stream in another was found at its place, and a capture of five
packets gave its addresses, name lookup and web address. Not tried yet: a real, obfuscated Android app, a real
manufacturer's firmware, a large capture, a running program.

## What this does not say

- A rea tool that reax can call is not a row reax covers: the ledger's counts did not change. A row moves
  only when a test in CI shows it.
- reax does not check rea's answers. `rea.call` says so in every result and reports `partial`.
- `rea.call` can run programs and reach devices or the network when the tool does. It runs outside reax's
  sandbox. File arguments, also those inside other arguments, must be inside the workspace or in the folder where rea
  unpacked something, and rea may not write into `.git`. Passed on unchecked: a program to start (`executable`,
  `executable_path`), `expected_server_path`, `inferior_tty`, and paths on a device or inside an app.
- Calls to rea run one after the other per workspace. At most four rea processes are kept, about 200 MB each; the
  one unused for longest is ended, and its opened target with it.
- When reax is killed outright (SIGKILL), rea and a program it started can go on for up to 30 seconds. After every other
  end they stop at once, or 30 seconds after the client has gone.
- Only a few of the 288 tools were tried. Many need a Mac, a device or an engine that is not installed.
- rea answers with a summary when an answer is over 32 KiB, and names the next call for the rest. That works in one
  `reax mcp` session; `reax op` asks for the whole answer instead.
- rea keeps its own cache in the user's cache folder (`~/.cache/rea` on Linux), outside the reax home.
- On a Mac rea builds a helper with Apple's Swift compiler before it starts a program. For Kuna, rea 7.2.0 counts that
  into the 10 seconds it allows for `kuna --version` and throws away an unfinished build, so on a slow Mac Kuna failed
  (CI, Intel Mac, 2026-12-29). reax therefore has rea build the helper first (`prepareKuna` in `src/bridge/rea.ts`),
  through a function inside rea that is not a published interface: check it at each update of rea.
- API keys and tokens in the environment are not passed on to rea.

## Next, in order

1. Tools that need a Mac, a phone or a running program, tried on real ones.
2. The redesign: which tools stay, which are grouped, and which of the suspended rules come back.
