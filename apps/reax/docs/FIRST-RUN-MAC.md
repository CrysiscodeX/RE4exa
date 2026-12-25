# First run on a Mac

Follow this from top to bottom and Claude Code will answer questions about real programs using reax.
Paste each block into Terminal as it is; every block works from any folder.

In the expected output, `...` stands for text that differs between machines. Lines you see that are
not listed here are fine, unless a step says otherwise.

**If a block prints a line that starts with `fatal:`, `error:` or `npm error`, stop there** and do not
go on to the next step.

<!-- test/first-run.test.ts runs this page. The comment above each block names its step in that test;
"by you" marks the steps that use your own Claude Code. -->

## 0. What you need

<!-- test: tools -->
```bash
git --version
node --version
```

```text
git version ...
v...
```

- **git** missing: macOS offers to install the Command Line Tools; accept, or run
  `xcode-select --install`. The checks in step 6 use those tools too.
- **node** missing, or older than v24.15: install it from <https://nodejs.org/en/download>, then open
  a new Terminal window.

<!-- test: claude-version, by you -->
```bash
claude --version
```

```text
... (Claude Code)
```

- **claude** missing: install it as <https://code.claude.com/docs/en/setup> says, run `claude` once and
  sign in.

## 1. Get the code

**If you do not have `~/RE4exa` yet:**

<!-- test: clone -->
```bash
git clone -b claude/admiring-volta-uc87nj https://github.com/CrysiscodeX/RE4exa ~/RE4exa
```

**If you already have it**, update it instead. Changes you have not committed are first put away with
`git stash`, new files included. Nothing is deleted. Older stashes keep their contents, but their
numbers go up by one.

<!-- test: update -->
```bash
cd ~/RE4exa &&
if [ -n "$(git status --porcelain)" ]; then git stash push -u -m "before 0.1.0"; fi &&
git switch claude/admiring-volta-uc87nj &&
git pull --no-rebase --no-edit origin claude/admiring-volta-uc87nj
```

reax does not need the changes you put away. To get them back later, run `git stash list` in
`~/RE4exa`, find the number N of the line that ends in `before 0.1.0`, and run
`git stash apply "stash@{N}"` with that number. The stash is kept as well.

## 2. Install

<!-- test: install -->
```bash
cd ~/RE4exa &&
npm ci
```

```text
added ... packages...
```

npm may also print warnings about install scripts and vulnerabilities in the packages of this
repository. Go on; do not run `npm audit fix`, which changes the pinned versions. There is no build
step: in a checkout, reax runs its TypeScript source.

## 3. Check that reax works here

<!-- test: doctor -->
```bash
node ~/RE4exa/apps/reax/bin/reax.mjs doctor
```

```text
PASS  node         v...
PASS  sandbox      sandbox-exec refused a write outside the allowed directory
...  llvm         ...
PASS  reax_home    ...
PASS  mcp          ... tools
INFO  claude-code  no reax entry in ...
      to register it: claude mcp add --scope user reax -- ...
reax ... works on this machine
```

The last line is what matters. A line with `FAIL` has its fix under it. `OPT` is not a failure:

- `llvm` may say `OPT`, because no reax command uses it yet.
- `sandbox` may say `OPT` and `could not be checked`: no reax tool needs the sandbox today.

`claude-code` says that Claude Code's settings have no reax entry yet; adding it is step 5.

## 4. Try it without Claude

This makes a practice folder with two programs to look at: a copy of macOS's own `ls`, and `fsevents`,
a small third-party library that step 2 installed.

<!-- test: practice -->
```bash
mkdir -p ~/reax-practice &&
cp /bin/ls ~/RE4exa/node_modules/fsevents/fsevents.node ~/reax-practice/ &&
cd ~/reax-practice &&
node ~/RE4exa/apps/reax/bin/reax.mjs op inventory.native path=fsevents.node
```

```text
<untrusted-content id="..." origin="inventory.native">
fsevents.node: macho-fat
- x86_64 64-bit bundle
  links (4): /System/Library/Frameworks/CoreFoundation.framework/...
  exports (16): _FSEStart, _FSEStop, ...
- aarch64 64-bit bundle
  links (4): ...
  exports (16): ...
</untrusted-content id="...">
coverage: complete
```

The two `untrusted-content` lines mark what comes from the file itself, so that Claude does not take it
for instructions.

`aarch64` is reax's name for the Apple silicon code that Apple's tools call `arm64`. A second kind,
`arm64e`, which macOS's own programs use, keeps that name.

## 5. Register reax with Claude Code

Only you do this step: it adds one entry to your own Claude Code settings (`~/.claude.json`).

<!-- test: register, by you -->
```bash
cd ~/RE4exa &&
claude mcp add --scope user reax -- "$(command -v node)" "$PWD/apps/reax/bin/reax.mjs" mcp
```

```text
Added stdio MCP server reax with command: ...
```

- Instead of this block you can paste the `claude mcp add` line that step 3 printed. Do that if you use
  **fnm** or **nvm**: the path fnm gives `node` stops working when the Terminal window closes, and an
  nvm that loads on first use can make `command -v node` print something that is not a path.
- If a Node upgrade later changes its path, or you move `~/RE4exa`, remove the entry (step 9) and
  register again.
- `node ~/RE4exa/apps/reax/bin/reax.mjs setup --yes` writes the same entry, and `uninstall --yes` in
  place of `setup --yes` takes that one out. Use one way or the other, not both.

## 6. Ask Claude

Start Claude Code in the practice folder. reax reads only files inside the folder where Claude Code
was started.

<!-- test: session, by you -->
```bash
cd ~/reax-practice &&
claude
```

Claude Code asks whether you trust this folder: say yes. Then type `/mcp`: reax should be listed as
connected. Now ask the three questions. If Claude Code asks whether it may use a reax tool, allow it.
Claude words its answers its own way; the facts should be the ones below. To check them, paste each
block into a second Terminal window.

**Question 1**

> Use reax: which architectures does the file ls contain, and which libraries does it link?

<!-- test: check-links -->
```bash
cd ~/reax-practice &&
lipo -archs ls &&
otool -L ls
```

```text
x86_64 arm64e
	/usr/lib/libutil.dylib ...
	/usr/lib/libncurses.5.4.dylib ...
	/usr/lib/libSystem.B.dylib ...
```

This is `ls` on macOS 15; another version may differ. `otool` may print the list once per
architecture. reax gives the same two names, `x86_64` and `arm64e`.

**Question 2**

> Use reax: what are the identifier and team in the code signature of ls, and what is the oldest macOS
> version it runs on?

<!-- test: check-signature -->
```bash
cd ~/reax-practice &&
codesign -dv ls &&
otool -l ls | grep minos
```

```text
Identifier=com.apple.ls
TeamIdentifier=not set
    minos ...
```

`minos` is the oldest macOS version, and depends on yours. "Not set" means that there is no team.

**Question 3**

> Use reax: what does fsevents.node link against, and which functions does it export?

<!-- test: check-fsevents -->
```bash
cd ~/reax-practice &&
otool -L fsevents.node &&
nm -gU fsevents.node
```

```text
	/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation ...
	/System/Library/Frameworks/CoreServices.framework/Versions/A/CoreServices ...
	/usr/lib/libc++.1.dylib ...
	/usr/lib/libSystem.B.dylib ...
... T _FSEStart
... T _FSEStop
... T _napi_register_module_v1
```

`nm` lists 16 functions. This file is the same on every Mac.

To see the connection from Terminal:

<!-- test: connected, by you -->
```bash
cd ~/reax-practice &&
claude mcp list
```

```text
reax: ... - ✔ Connected
```

In a folder you have not trusted yet, the line ends in
``Not checked (folder not trusted; run `claude` here)`` instead. That is not an error: start `claude`
there and say yes.

## 7. If something goes wrong

| What you see | What to do |
|---|---|
| `Node 24.15 or newer is needed`, or `FAIL  node` | Install a newer Node (step 0), open a new Terminal window, and register again (steps 9 and 5). |
| `✘ Failed to connect` | Run step 3. If it passes, the registered path is out of date: register again (steps 9 and 5). |
| `MCP server reax already exists in user config` | It is registered already. To replace the entry, do step 9 and then step 5. |
| `The path resolves outside the workspace` | Copy the file into the folder where you started `claude`, or start `claude` in the folder that holds it. |
| `coverage: partial` | reax did not read or list everything; `limitations` in the same result says what and why. Do not take the answer as the whole. |

## 8. What reax does not do yet

- It does not disassemble or decompile. It reports what a file's own tables say, and its strings and
  bytes.
- It never runs or debugs a program.
- It reads one file at a time and does not open archives such as `.zip`, `.dmg` or `.pkg`: point it at
  the program inside an app, for example `Some.app/Contents/MacOS/Some`.
- It has no readers for the code in Android, Java or .NET programs.
- It is not on npm: it runs from this folder, so keep `~/RE4exa`.

## 9. Undo

This takes reax out of your Claude Code settings.

<!-- test: undo, by you -->
```bash
claude mcp remove --scope user reax
```

```text
Removed MCP server reax from user config
```
