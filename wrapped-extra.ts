// Claude Wrapped: sources beyond this box's Claude Code transcripts, read into the same per-file partials
// that wrapped-worker.ts makes, so buildWrapped merges them like any other session. Owner only.
//
// config.json `wrappedSources` (every key optional):
//   claude:   folders of Claude Code transcripts copied from other machines (a laptop's ~/.claude/projects).
//             They go through wrapped-worker.ts unchanged, so the same human/automated rules apply.
//   codex:    Codex `sessions` folders (this box's ~/.codex/sessions, a laptop copy). An `ct-app` folder beside one
//             holds the app's chat metadata; a chat there with a parentSession was delegated by another chat.
//   claudeAi: conversations.json files from claude.ai data exports.
//
// Codex: `codex exec` runs (scripts and bots) are skipped. Thread spawns and delegated chats become subagent
// partials of their parent, so their tokens count only when the parent is a person's session.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HIDDEN_STRIP } from "./user-rows.ts";
import { newPartial, recordPrompt, type FilePartial } from "./wrapped-worker.ts";
import { addActivity, categorize, cleanPrompt, projectName, tzFor, type Tz } from "./wrapped-stats.ts";

export interface WrappedSources { claude?: string[]; codex?: string[]; claudeAi?: string[] }

export function listJsonl(dir: string, out: string[] = []): string[] {
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listJsonl(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

const inc = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] || 0) + n; };
const LANG_EXT: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", py: "Python", go: "Go", rs: "Rust",
  java: "Java", c: "C", h: "C", cpp: "C++", cc: "C++", hpp: "C++", html: "HTML", css: "CSS", md: "Markdown", sh: "Shell", tex: "LaTeX", m: "MATLAB",
};

// app chat id -> parent, from <codex dir>/ct-app/*.json
function delegatedChats(sessionsDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(dirname(sessionsDir), "ct-app");
  let names: string[]; try { names = readdirSync(dir); } catch { return out; }
  const metas: { id?: string; threadId?: string; parentSession?: string; agentDepth?: number }[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try { metas.push(JSON.parse(readFileSync(join(dir, n), "utf8"))); } catch { /* unreadable metadata */ }
  }
  // A parent that is itself a Codex app chat is named by its app id; partials are keyed by thread id.
  const threadOf = new Map(metas.filter((m) => m.id && m.threadId).map((m) => [m.id!, m.threadId!]));
  for (const m of metas) {
    if (m.threadId && (m.parentSession || (m.agentDepth || 0) > 0)) out.set(m.threadId, threadOf.get(m.parentSession || "") || m.parentSession || "");
  }
  return out;
}

// One Codex rollout file -> partial. Returns null for exec runs and files with nothing in the year.
export function codexPartial(file: string, year: number, tz: Tz, delegated: Map<string, string>, hide: string[] = []): FilePartial | null {
  const [yStart, yEnd] = tz.yearRange(year);
  let lines: string[];
  try { lines = readFileSync(file, "utf8").split("\n"); } catch { return null; }
  let meta: { id?: string; cwd?: string; source?: unknown; originator?: string };
  try { meta = JSON.parse(lines[0]).payload || {}; } catch { return null; }
  if (meta.source === "exec" || meta.originator === "codex_exec") return null;
  const spawn = typeof meta.source === "object" && meta.source ? (meta.source as { subagent?: { thread_spawn?: { parent_thread_id?: string } } }).subagent?.thread_spawn : undefined;
  const sid = meta.id || basename(file, ".jsonl");
  const sub = !!spawn || delegated.has(sid);
  const P = newPartial(sid, sub);
  if (sub) P.parent = spawn?.parent_thread_id || delegated.get(sid) || null;
  P.entry = "codex";
  const cwd = meta.cwd || null;
  const pr = projectName(cwd);
  const g = { text: "", n: 0 };
  let model = "codex", lastTs = 0;
  const touch = (ts: number): string | null => {
    if (!ts || ts < yStart || ts >= yEnd) return null;
    if (!P.first || ts < P.first) P.first = ts;
    if (ts > P.last) P.last = ts;
    lastTs = addActivity(P.iv, lastTs, ts);
    return tz.dayKey(ts);
  };
  const day = (k: string) => (P.days[k] ||= { p: 0, w: 0, m: 0, t: 0, pj: {} });
  for (const line of lines) {
    if (!line) continue;
    let o: { type?: string; timestamp?: string; payload?: any };
    try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload;
    if (!p || typeof p !== "object") continue;
    if (o.type === "turn_context") { if (p.model) model = p.model; continue; }
    if (o.type === "event_msg" && p.type === "thread_settings_applied") { model = p.thread_settings?.model || model; continue; }
    const ts = Date.parse(o.timestamp || "");
    if (o.type === "token_usage_record") {
      const dk = touch(ts);
      if (!dk) continue;
      const u = p.usage || {};
      const cached = u.cached_input_tokens || 0;
      const m = (P.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      m.msgs++;
      m.input += Math.max(0, (u.input_tokens || 0) - cached); // OpenAI input_tokens includes the cached part
      m.cacheRead += cached;
      m.cacheWrite += u.cache_write_input_tokens || 0;
      m.output += u.output_tokens || 0;
      day(dk).t += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_write_input_tokens || 0);
      if (!sub) day(dk).m++;
      continue;
    }
    if (o.type !== "event_msg") continue;
    if (p.type === "turn_aborted" && p.reason === "interrupted") { if (!sub) P.interrupts++; continue; }
    if (p.type !== "item_completed" || !p.item) continue;
    const it = p.item;
    const dk = touch(ts);
    if (!dk) continue;
    if (it.type === "UserMessage") {
      if (sub) continue;
      const raw = (it.content || []).filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n");
      const text = cleanPrompt(raw.replace(HIDDEN_STRIP, ""));
      if (!text || text.startsWith("<")) continue;
      recordPrompt(P, tz, ts, dk, text, pr, g);
    } else if (it.type === "AgentMessage") {
      if (!sub) for (const c of it.content || []) if (typeof c?.text === "string") P.claudeWords += c.text.split(/\s+/).filter(Boolean).length;
    } else if (it.type === "CommandExecution") {
      inc(P.tools, "Bash");
      const cmd = Array.isArray(it.command) ? String(it.command[it.command.length - 1]) : String(it.command || "");
      if (/\bgit\b[^\n]*\bcommit\b/.test(cmd)) P.gitCommits++;
      if (/\bgit\b[^\n]*\bpush\b/.test(cmd)) P.gitPushes++;
    } else if (it.type === "McpToolCall") {
      inc(P.tools, "MCP"); inc(P.mcp, it.server || "mcp");
      if (it.tool === "agent_spawn") inc(P.agents, "codex");
    } else if (it.type === "FileChange") {
      for (const [fp, ch] of Object.entries((it.changes || {}) as Record<string, { type?: string; content?: string; unified_diff?: string }>)) {
        const add = ch?.type === "add";
        inc(P.tools, add ? "Write" : "Edit");
        const lang = LANG_EXT[(fp.split(".").pop() || "").toLowerCase()];
        if (lang) inc(P.langs, lang, 3);
        const body = add ? ch.content : ch.unified_diff;
        if (typeof body === "string") P.linesWritten += add ? body.split("\n").length : body.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
      }
    } else if (it.type === "Extension" && /search/.test(it.kind || "")) {
      inc(P.tools, "WebSearch"); P.webSearches++;
    } else if (it.type === "ImageView") {
      inc(P.tools, "Read");
    } else if (it.type === "SubAgentActivity" && it.kind === "started") {
      inc(P.agents, "codex");
    }
  }
  P.project = pr;
  if (cwd && hide.some((h) => cwd.startsWith(h))) P.human = false;
  if (!P.human || sub) P.iv = [];
  if (P.human) P.category = categorize(g.text);
  if (!P.first && !Object.keys(P.models).length) return null;
  return P;
}

const CLAUDE_AI_TOOLS: Record<string, string> = {
  bash_tool: "Bash", view: "Read", str_replace: "Edit", create_file: "Write", web_search: "WebSearch", web_fetch: "WebFetch",
};

// One claude.ai export -> one partial per conversation. No token counts exist in the export.
export function claudeAiPartials(file: string, year: number, tz: Tz): FilePartial[] {
  const [yStart, yEnd] = tz.yearRange(year);
  let convs: any[];
  try { convs = JSON.parse(readFileSync(file, "utf8")); } catch { return []; }
  if (!Array.isArray(convs)) return [];
  const out: FilePartial[] = [];
  for (const c of convs) {
    const P = newPartial("claude.ai:" + (c.uuid || out.length), false);
    P.entry = "claude.ai"; P.project = "claude.ai";
    const g = { text: "", n: 0 };
    let lastTs = 0;
    const msgs = (Array.isArray(c.chat_messages) ? c.chat_messages : [])
      .map((m: any) => ({ m, ts: Date.parse(m.created_at || m.updated_at || c.created_at || "") }))
      .filter((x: { ts: number }) => x.ts >= yStart && x.ts < yEnd)
      .sort((a: { ts: number }, b: { ts: number }) => a.ts - b.ts);
    for (const { m, ts } of msgs) {
      if (!P.first || ts < P.first) P.first = ts;
      if (ts > P.last) P.last = ts;
      lastTs = addActivity(P.iv, lastTs, ts);
      const dk = tz.dayKey(ts);
      const blocks: any[] = Array.isArray(m.content) ? m.content : [];
      const text = (blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n") || m.text || "").trim();
      if (m.sender === "human") {
        if (text) recordPrompt(P, tz, ts, dk, text, "claude.ai", g);
      } else if (m.sender === "assistant") {
        (P.days[dk] ||= { p: 0, w: 0, m: 0, t: 0, pj: {} }).m++;
        if (text) P.claudeWords += text.split(/\s+/).filter(Boolean).length;
        if (/absolutely right/i.test(text)) P.absolutelyRight++;
        for (const b of blocks) {
          if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
          // the app's tool names, mapped onto Claude Code's where one matches, so the toolbox compares like with like
          const name = CLAUDE_AI_TOOLS[b.name] || (b.name.includes(":") || b.name.startsWith("mcp__") ? "MCP" : b.name);
          inc(P.tools, name);
          if (name === "WebSearch") P.webSearches++;
          if (name === "WebFetch") P.webFetches++;
        }
      }
    }
    if (!P.human) continue;
    P.category = categorize(g.text);
    out.push(P);
  }
  return out;
}

// Every partial from codex and claudeAi sources. Claude folders are listed by extraClaudeFiles instead, so they
// share the worker pool and per-file cache.
export function extraPartials(src: WrappedSources, year: number, tzName: string, hide: string[] = []): { partials: FilePartial[]; counts: Record<string, number> } {
  const tz = tzFor(tzName);
  const [yStart] = tz.yearRange(year);
  const partials: FilePartial[] = [];
  const counts: Record<string, number> = {};
  for (const dir of src.codex || []) {
    const delegated = delegatedChats(dir);
    let n = 0;
    for (const f of listJsonl(dir)) {
      try { if (statSync(f).mtimeMs < yStart) continue; } catch { continue; }
      const P = codexPartial(f, year, tz, delegated, hide);
      if (P) { partials.push(P); if (P.human && !P.sub) n++; }
    }
    counts["codex " + dir] = n;
  }
  // No mtime filter here: an unzipped export carries 1980 file times.
  for (const f of src.claudeAi || []) {
    if (!existsSync(f)) { counts["claude.ai " + f] = -1; continue; }
    const ps = claudeAiPartials(f, year, tz);
    partials.push(...ps);
    counts["claude.ai " + f] = ps.length;
  }
  return { partials, counts };
}

export function extraClaudeFiles(src: WrappedSources): string[] {
  return (src.claude || []).flatMap((d) => listJsonl(d));
}
