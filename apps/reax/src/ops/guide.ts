// The working guides of the two merged projects, readable by any agent: leanrea's skill (copied to
// skills/leanrea, MIT, © 2026 AICodeKing) and the skill rea ships in its own package.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reaPackage } from "../bridge/rea.ts";
import { PLATFORMS } from "../ledger/schema.ts";
import type { Operation, OpResult } from "./types.ts";

const LEANREA = join(import.meta.dirname, "..", "..", "skills", "leanrea", "SKILL.md");

export const guideRead: Operation = {
  tool: "fetch",
  name: "guide.read",
  summary:
    "How to approach a target: leanrea (the fastest plain shell command for each kind of file, and the traps) or rea (how to work with rea's tools).",
  input: {
    type: "object",
    properties: { guide: { type: "string", enum: ["leanrea", "rea"], default: "leanrea" } },
    additionalProperties: false,
  },
  effect: "read",
  cost: "cheap",
  untrusted: false,
  platforms: [...PLATFORMS],
  examples: [
    { title: "leanrea's guide", workspace: "fixtures", args: { guide: "leanrea" }, expect: { guide: "leanrea" } },
  ],
  covers: [],
  async run(_ctx, args): Promise<OpResult> {
    const guide = String(args.guide);
    const file =
      guide === "leanrea" ? LEANREA : join(reaPackage().dir, "skills", "reverse-engineer-anything", "SKILL.md");
    const text = readFileSync(file, "utf8");
    return { data: { guide, text }, text, coverage: "complete", limitations: [] };
  },
};
