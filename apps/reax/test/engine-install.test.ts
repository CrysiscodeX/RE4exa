// The engines `reax engine install` fetches, for real: download, checksum, unpacking, and one answer of rea's that
// needs each. Expected values come from the fixtures' sources. Needs the network, so it runs when REAX_CORPUS=1.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { ENGINES, engineProgram, installEngine } from "../src/bridge/engines.ts";
import { closeReaSessions } from "../src/bridge/rea.ts";
import { runOperation } from "../src/ops/registry.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "reax-engines-")));
const workspace = join(import.meta.dirname, "..", "fixtures", "bin");
after(() => {
  closeReaSessions();
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const network = process.env.REAX_CORPUS === "1" ? false : "downloads the engines: set REAX_CORPUS=1";
const skip = (name: string) =>
  network || (!ENGINES[name]!.assets[`${process.platform}-${process.arch}`] && `no ${name} build for this machine`);
const call = async (args: object) => JSON.stringify((await runOperation("rea.call", args, { workspace, home })).data);

test("Kuna is installed, twice at once too, and decompiles a program", { skip: skip("kuna") }, async () => {
  const both = await Promise.all([installEngine(home, "kuna"), installEngine(home, "kuna")]);
  for (const r of both) assert.equal(r.path, engineProgram(home, "kuna"));
  assert.deepEqual(readdirSync(join(home, "engines")), [`kuna-${ENGINES.kuna!.version}`]);
  const code = await call({
    tool: "procedure_pseudo_code",
    open: "hello-x86_64-linux-gnu.2.28-g",
    arguments: { procedure: "main" },
  });
  assert.match(code, /printf/);
});

test("WABT is installed over a folder without its program, and reads a module", { skip: skip("wabt") }, async () => {
  const { path } = await installEngine(home, "wabt");
  rmSync(path);
  assert.equal((await installEngine(home, "wabt")).reused, false);
  assert.match(await call({ tool: "inspect_wasm_artifact", arguments: { path: "hello-wasm32-wasi-s.wasm" } }), /wasi/);
});

for (const [name, e] of Object.entries(ENGINES))
  if (!e.assets[`${process.platform}-${process.arch}`])
    test(`${name}, which is not for this machine, is not downloaded, and the error says what to do instead`, async () => {
      await assert.rejects(
        installEngine(home, name, () => assert.fail("downloaded")),
        (x) => isCoreError(x, "engine_unavailable") && String(x.detail?.remediation).includes(e.otherwise ?? e.env),
      );
    });
