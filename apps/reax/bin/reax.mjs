#!/usr/bin/env node
// The reax command. Installed (this file's real path is inside a node_modules directory) it runs the
// built dist/cli.js, because Node does not strip types there; anywhere else it runs the TypeScript
// source, so a stale dist/ in a checkout is never used. The Node version is checked first; keep this
// file to syntax and imports that an older Node accepts, or that check cannot run.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE = [24, 15]; // package.json's engines field

function fail(message) {
  process.stderr.write(`reax: ${message}\n`);
  process.exit(1);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1]))
  fail(
    `Node ${MIN_NODE.join(".")} or newer is needed, and this is Node ${process.versions.node} (${process.execPath}); get it from https://nodejs.org/en/download`,
  );

const root = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const installed = root.split(sep).includes("node_modules");
const entry = installed ? join(root, "dist", "cli.js") : join(root, "src", "cli.ts");
if (!existsSync(entry))
  fail(
    installed
      ? `${entry} is missing, so this package was packed without its build; reinstall reax from a complete tarball`
      : `${entry} is missing; run reax from a complete checkout, or install its tarball`,
  );

const flags = installed ? [] : ["--conditions=source", "--disable-warning=ExperimentalWarning"];
const child = spawn(process.execPath, [...flags, entry, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("error", (e) => fail(`cannot start ${process.execPath}: ${e.message}`));
child.on("exit", (code, signal) => process.exit(signal ? 128 + constants.signals[signal] : code));
// On Windows the console sends Ctrl+C to the child as well, and child.kill() would end it without
// its cleanup, so there the launcher only stays alive until the child exits.
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(s, () => {
    if (process.platform !== "win32") child.kill(s);
  });
