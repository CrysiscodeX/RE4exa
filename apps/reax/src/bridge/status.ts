// reax engine list: which engines are installed, and which of rea's tools can run on this machine. The second
// part is rea's own report (its tool binary_session), sorted and shortened; it starts rea.
import { isCoreError } from "@re4exa/core/errors";
import { runOperation } from "../ops/registry.ts";
import { oneLine } from "../setup/checks.ts";
import { ENGINES, engineProgram } from "./engines.ts";

export interface EngineState {
  engine: string;
  about: string;
  version: string;
  /** null when it is not installed */
  path: string | null;
  /** how to get it, or what to do where there is no build for this machine */
  next?: string;
  needs?: string;
}

export interface Waiting {
  tools: string[];
  why: string;
}

export interface ReaState {
  version: string;
  tools: number;
  ready: number;
  /** They work on an opened program: `open` in rea.call. */
  need_open_program: number;
  /** The programs rea can take functions and decompiled code from. */
  decompilers: string[];
  waiting: Waiting[];
}

export interface EngineList {
  engines: EngineState[];
  rea: ReaState | { error: string };
}

interface Group {
  names?: string[];
  available?: boolean;
  reason?: string;
  remediation?: string | null;
  modes?: { available?: boolean; remediation?: string | null }[];
}
interface Report {
  tool_availability?: { groups?: Group[] };
  analysis_provider_candidates?: { provider?: { name?: string }; availability?: { status?: string } }[];
}

/** rea's report as counts, and the tools that wait for something with what that is. */
export function reaState(version: string, r: Report): ReaState {
  const groups = r.tool_availability?.groups;
  if (!Array.isArray(groups)) throw new Error("rea's report has no list of tools");
  const s: ReaState = { version, tools: 0, ready: 0, need_open_program: 0, decompilers: [], waiting: [] };
  for (const g of groups) {
    const names = g.names ?? [];
    s.tools += names.length;
    // some tools have several ways to work: one that is there is enough
    if (g.available ?? g.modes?.some((m) => m.available)) s.ready += names.length;
    else if (g.reason === "target_required") s.need_open_program += names.length;
    else {
      const said =
        g.remediation ?? g.modes?.find((m) => m.remediation)?.remediation ?? g.reason ?? "rea gives no reason";
      const ours = Object.entries(ENGINES).find(([, e]) => said.includes(e.env));
      s.waiting.push({ tools: names, why: ours ? `reax engine install ${ours[0]}` : said });
    }
  }
  for (const c of r.analysis_provider_candidates ?? [])
    if (c.availability?.status === "available") s.decompilers.push(c.provider?.name ?? "unnamed");
  return s;
}

export async function engineList(home: string, workspace: string): Promise<EngineList> {
  const engines = Object.entries(ENGINES).map(([engine, e]): EngineState => {
    const path = engineProgram(home, engine);
    const here = e.assets[`${process.platform}-${process.arch}`];
    const next = here ? `reax engine install ${engine}` : (e.otherwise ?? "no build for this machine");
    return {
      engine,
      about: e.about,
      version: e.version,
      path,
      ...(path ? {} : { next }),
      ...(e.needs ? { needs: e.needs } : {}),
    };
  });
  try {
    const { data } = await runOperation("rea.call", { tool: "binary_session" }, { workspace, home });
    const d = data as { engine: { version: string }; result: { result?: Report } };
    return { engines, rea: reaState(d.engine.version, d.result.result ?? {}) };
  } catch (e) {
    const d = (isCoreError(e) ? e.detail : undefined) as Record<"why" | "reason" | "stderr", unknown> | undefined;
    return { engines, rea: { error: [(e as Error).message, d?.why, d?.reason, d?.stderr].filter(Boolean).join(": ") } };
  }
}

/** The lines quote paths and rea's words, so none may hold a line break or a control character. */
const text = (lines: string[]) => lines.map((l) => l.slice(0, l.search(/\S/)) + oneLine(l)).join("\n");

/** The list for a person. */
export function engineListText(l: EngineList): string {
  const lines = ["Engines reax installs:"];
  for (const e of l.engines) {
    lines.push(`  ${e.engine.padEnd(7)} ${e.path ? `installed: ${e.path}` : `not installed; ${e.next}`}`);
    lines.push(`          ${e.about}${e.needs ? `; needs ${e.needs}` : ""}`);
  }
  if ("error" in l.rea) return text([...lines, `rea's tools cannot be used: ${l.rea.error}`]);
  const { version, tools, ready, need_open_program, decompilers, waiting } = l.rea;
  lines.push(
    `rea ${version}: ${tools} tools`,
    `  ${ready} can run now`,
    `  ${need_open_program} work on a program opened first; decompilers for them: ${decompilers.join(", ") || "none"}`,
    `  ${waiting.reduce((n, w) => n + w.tools.length, 0)} wait for something else:`,
  );
  for (const w of waiting) {
    const more = w.tools.length > 3 ? ` and ${w.tools.length - 3} more` : "";
    // rea words this for an agent; a person reads it here
    const why = w.why.replace(" Explain this to the person and ask before installing it.", "");
    lines.push(`    ${w.tools.slice(0, 3).join(", ")}${more}`, `      ${why}`);
  }
  return text(lines);
}
