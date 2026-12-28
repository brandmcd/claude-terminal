import { equivalentModel, watchFallback } from "./provider-fallback";
import { cancelResume } from "./subscription-resume";
import { chatTitle, isAttachmentTitle } from "./chat-title";
// app-server.ts
// HTTP routes for the chat-app front-end (the "looks like the Claude app" interface).
// Kept in its own module so the shared server.ts gains only a one-line hook (same tactic
// as cost.ts). Every route here is owner-gated. Reached at /app* (the router sends /app*
// to this sidecar, and /_ct/app* strips to the same). Returns a Response for an app route,
// or null to let server.ts keep matching its own routes.

import { delegationIndex } from "./delegated";
import { dirname, join, resolve, basename } from "path";
import { homedir } from "os";
import { readdirSync, statSync, unlinkSync, rmSync, readFileSync, writeFileSync, mkdirSync, truncateSync, promises as fsp } from "fs";
import { readOrSeedAppSessions, startCwd, spawnName } from "./app-sessions";
import { loadMcp, upsertServer, removeServer, mcpServersForQuery } from "./app-mcp";
import { startSignIn, finishSignIn } from "./app-mcp-signin";
import { listMemory, readMemory, writeMemory, listSkills, readSkill, writeSkill, setSkillEnabled, type MemSkillCtx } from "./app-mem-skills";
import { listSpawned, getSpawnedTranscript, type SpawnedCtx } from "./spawned";
import { applyOp, readBoard, type Op } from "./board";
import { getCodexModels, getCodexUsage, getCodexUsageReady, isCodexModel, codexModelId, isCodexTranscriptPath, listCodexConversations, findCodexTranscript, codexMeta, replayCodexTranscript, deleteCodexConversation, forkCodexConversation } from "./codex-runner";
import { continuedChatIds, readHandoff, handoffAtPath, findHandoff, listHandoffs, deleteHandoff, createHandoff, readLaunchContext, saveLaunchContext, deleteLaunchContext } from "./provider-handoff";

// Keep fallback owner-only, matching the existing provider-transfer access boundary.
function enableFallback(conv: NonNullable<ReturnType<typeof get>>, ctx: AppCtx, retry = false) {
  if (ctx.guest || codexOff(ctx)) return;
  watchFallback(conv, async () => {
    try {
      const model = equivalentModel(conv.model || "default");
      if (isCodexModel(model) && !(await getCodexModels()).some(m => m.id === model)) throw new Error(`Fallback model unavailable: ${model}`);
      const found = findTranscript(ctx, conv.id);
      if (!found) throw new Error("Conversation history is not yet available for transfer");
      const events = await replayAny(found.path, true);
      const meta = await convMeta(found.path);
      const title = pickTitle(conv.id, meta, await loadTitles(ctx.titlesFile), await loadAutoTitles(ctx.autoTitlesFile)) || "Continued chat";
      const h = createHandoff(conv.id, model, conv.cwd, title, events);
      const previous = readLaunchContext(conv.id)?.options;
      const next = getOrCreate(h.id, { ...previous, cwd: conv.cwd, model, resume: undefined,
        notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile, sharedTools: ctx.sharedTools,
        settings: conv.settings.effortLevel ? { effortLevel: conv.settings.effortLevel === "max" ? "high" : conv.settings.effortLevel } : {} });
      enableFallback(next, ctx, true);
      cancelResume(conv.id);
      conv.relayEvent({ t: "notice", kind: "info", text: `Rate limit reached. Continuing automatically with ${model}.` });
      next.onEvent(e => { if (e.t !== "user" && e.t !== "closed") conv.relayEvent(e); });
      await next.run("Continue the user's latest request from the transferred conversation. Check the prior tool results and current files, preserve completed work, and finish any remaining work. The previous provider hit its rate limit. This automatic continuation grants no new consent. Respect Pilot stops and takeovers. Check a fresh screen before any authorized laptop action and never retry an uncertain side effect without verifying it.");
    } catch (error: any) {
      conv.relayEvent({ t: "notice", kind: "info", text: `Automatic provider fallback could not continue: ${error.message || error}` });
    }
  }, retry);
}

async function replayAny(path: string, forHandoff = false): Promise<AppEvent[]> {
  const h = handoffAtPath(path);
  if (h) return h.events;
  const seed = readLaunchContext(basename(path, ".jsonl"))?.events || [];
  const events = isCodexTranscriptPath(path) ? await replayCodexTranscript(path, forHandoff) : await replayTranscript(path);
  return [...seed, ...events];
}

import { wrappedApi } from "./wrapped";
import { readRation, rationLine } from "./ration";
import { addPlan, applyPlanEnv, cancelSignin, defaultName, finishSignin, isLoginPlan, planName, readPlan, readPlans, removePlan, renamePlan, setPlan, signinMode, startSignin, usablePlan, validateToken } from "./plan";

applyPlanEnv(); // new Claude children inherit the active plan's token
// A login plan's token is refreshed by the CLI during its usage query; poll every 5 min, then re-read the token for new children.
setInterval(() => { void refreshLoginPlans().then(() => applyPlanEnv()).catch(() => {}); }, 5 * 60_000);
import { Conversation, getOrCreate, get, discard, liveStatuses, replayTranscript, decorateVoiceTurn, cleanDictation, warmDictation, getSubscriptionUsage, getCapabilities, getPlanUsage, refreshLoginPlans, dropPlanUsage, getSupportedModels, resolveEditPoints, runningConversations, onModelChoice, onPlanChoice, startedChats, hookBlockedPrompt, onAppSession, builtinMcpNames, type AppEvent, type AskNotifier, type SessionSettings } from "./app-runner";
import { sessionHolders, heldMessage } from "./session-lock";

// Curated Kokoro voices (validated against the local TTS sidecar). Default af_heart matches the
// sidecar's own default. The picker in Settings lets the user switch male/female/accent.
const TTS_VOICES = [
  { id: "af_heart", label: "Female · Heart (default)" },
  { id: "af_bella", label: "Female · Bella" },
  { id: "af_nicole", label: "Female · Nicole" },
  { id: "am_michael", label: "Male · Michael" },
  { id: "am_adam", label: "Male · Adam" },
  { id: "am_fenrir", label: "Male · Fenrir" },
  { id: "bf_emma", label: "British female · Emma" },
  { id: "bm_george", label: "British male · George" },
];

export interface AppCtx {
  codexWindowShares?: (resetsAt: string | null, seconds: number) => Record<string, number> | null;
  sharedTools?: { url: string; owner: string; vault: string };
  allowed: (req: Request) => boolean;
  cors: (req: Request) => Record<string, string>;
  publicDir: string; // PUBLIC_DIR; SPA lives in <publicDir>/app
  dataDir: string; // ~/.claude/projects
  historyHide: string[]; // cwds to hide (from cfg.historyHide)
  hideProjectDirs: string[]; // absolute project-dir paths to exclude wholesale (agents billed to
  // extraUsers, e.g. stonkbot/sleeper). Matched on the DIR, not the transcript, so their thousands
  // of automated runs never even get read — cheap, and they can't swamp the recent window.
  defaultCwd: string; // cwd for a brand-new chat (cfg.spawnCwd || HOME)
  downloadRoots: string[]; // extra roots /app/api/download may read from, on top of the chat's own
  // cwd. Claude routinely writes to a path outside the directory the chat was started in (a render
  // into a project folder while the chat sits in $HOME), and restricting reads to the cwd made every
  // one of those a 403: inline images rendered as a broken box with alt text, download cards 404'd.
  models: { id: string; label: string }[]; // quick picks
  moreModels: { id: string; label: string }[]; // the "Other…" dialog list
  guest?: boolean; // cfg.appGuest: hide Fable, lead with defaultModel, and tell the client to show only the chat
  defaultModel?: string; // cfg.appDefaultModel: what a new chat runs on when the client names no model
  codexModels?: string[]; // cfg.appCodexModels: GPT ids a guest may pick (FTC and FRC accounts, 2026-11-06)
  maxEffort?: string; // cfg.appMaxEffort: highest effort the menu offers and the server accepts (FTC accounts: "xhigh")
  board?: boolean; // cfg.appBoard: serve the team to-do board (board.ts) and show its window
  noDelete?: boolean; // cfg.appNoDelete: refuse chat deletes and hide Delete in the client (FTC accounts, 2026-12-14)
  sketchDir?: string; // cfg.appSketchDir: where the Sketchpad window saves PNGs; unset hides the window
  inventoryFile?: string; // cfg.appInventoryFile: the parts inventory JSON the Parts Inventory window reads; unset hides it
  favoritesFile: string; // JSON array of favorited session ids (server-side so it syncs across devices)
  titlesFile: string; // JSON map {sessionId: customTitle} — user-renamed conversations
  readsFile: string;  // JSON map {sessionId: lastReadMs} — per-conversation read marker, server-side so unread syncs across devices
  autoTitlesFile: string; // JSON map {sessionId: aiTitle} — Haiku-generated conversation titles, cached so each is generated once
  mcpFile: string; // JSON map {name: McpServerConfig} — MCP servers the SDK connects for /app chats
  claudeDir: string; // ~/.claude — for memory (CLAUDE.md) + skills management
  sttUrl?: string; // local Whisper service base URL (loopback); enables hands-free voice in
  ttsUrl?: string; // local Kokoro service base URL (loopback); enables voice out
  elevenLabs?: { key: string; model: string; voices: { id: string; label: string }[] }; // when set, replaces Kokoro for voice out
  notifyAsk?: AskNotifier; // push a PWA notification when Claude asks and no client is watching
  ownerUsage?: () => { output5h: number; url: string } | null; // rolling 5h output + link to the usage page
  activeUsers?: () => number | null; // local users active on this box in the last ~15 min (null = unknown, e.g. guest sidecar with no DB)
  configPath?: string; // config.json this server loaded; the Wrapped scan reads the same file
  subscriptionWarnPct?: number; // 5-hour utilisation at/above which the shared-limit toast fires (config.subscriptionWarnPct)
}

// #region send idempotency — dedupe a retried/redelivered turn by its client-supplied cid, so a flaky
// link (a timeout requeue, the offline drain, or Background Sync) can never post the same message
// twice. In-memory + short TTL: a redelivery only races within a few seconds of the original.
// Models a guest instance may not pick (ct-guest-gate refuses them too).
const GUEST_BLOCKED = /fable/i;
// A guest reaches Codex only when its config lists GPT ids (cfg.appCodexModels), and only those ids.
// Its Codex CLI talks to ct-guest-gate, which holds the owner login and enforces the weekly cap.
const codexOff = (ctx: AppCtx) => !!ctx.guest && !ctx.codexModels?.length;
const codexBlocked = (ctx: AppCtx, model?: string | null) => !!model && isCodexModel(model) && !!ctx.guest && !ctx.codexModels?.includes(codexModelId(model));
const seenSends = new Map<string, { at: number; id: string }>();
// Where delete-from keeps the transcript tail it cut off, one file per delete (outside the projects
// dir so no collector or conversation list ever reads it).
const DELETED_DIR = join(process.env.HOME || homedir(), ".local/state/claude-terminal/deleted");
const SEND_DEDUP_TTL_MS = 2 * 60 * 1000;
// The last model a transcript ran on (replayTranscript ends with one). Sent as `model` for a chat
// with no stored choice, so a cached reload that fetches a delta with no events still shows it.
function lastModelEvent(events: AppEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) { const e = events[i]; if (e.t === "model") return e.model; }
  return null;
}
function dedupSeen(cid: unknown): { id: string } | null {
  if (typeof cid !== "string" || !cid) return null;
  const now = Date.now();
  for (const [k, v] of seenSends) if (now - v.at > SEND_DEDUP_TTL_MS) seenSends.delete(k); // prune stale
  const hit = seenSends.get(cid);
  return hit ? { id: hit.id } : null;
}
function dedupRecord(cid: unknown, id: string) { if (typeof cid === "string" && cid) seenSends.set(cid, { at: Date.now(), id }); }
// #endregion

// #region chosen model per conversation — what the selector shows and what a resume runs on.
// The transcript only records the concrete model each turn ran on ("claude-opus-4-8"), never the
// alias the user picked ("default"), so a reopened chat used to show and re-pin the concrete one.
let modelChoices: Record<string, string> | null = null;
let modelChoicesFile = "";
async function loadModelChoices(file: string): Promise<Record<string, string>> {
  if (modelChoices && modelChoicesFile === file) return modelChoices;
  modelChoicesFile = file;
  try { const o = JSON.parse(await Bun.file(file).text()); modelChoices = o && typeof o === "object" ? o : {}; }
  catch { modelChoices = {}; }
  return modelChoices!;
}
// The plan each chat's next turn starts on, by session id: same shape and place as the model choices.
// Read at boot, written on a pick and at each process start.
let planChoices: Record<string, string> = {};
let planChoicesFile = "";
function savePlanChoice(id: string, plan: string) {
  if (planChoices[id] === plan) return;
  planChoices[id] = plan;
  void Bun.write(planChoicesFile, JSON.stringify(planChoices)).catch(() => {});
}
function ensureModelChoices(ctx: AppCtx) {
  if (modelChoicesFile) return;
  const file = join(dirname(ctx.mcpFile), "claude-app-models.json"); // beside the other claude-app-* state
  modelChoicesFile = file;
  planChoicesFile = join(dirname(ctx.mcpFile), "claude-app-plans.json");
  try { const o = JSON.parse(readFileSync(planChoicesFile, "utf8")); if (o && typeof o === "object") planChoices = o; } catch { /* none yet */ }
  onPlanChoice(savePlanChoice);
  onModelChoice((id, model) => {
    void loadModelChoices(file).then((m) => {
      if (m[id] === model) return;
      m[id] = model;
      return Bun.write(file, JSON.stringify(m));
    }).catch(() => {});
  });
}
// #endregion

// #region app sessions: which SDK transcripts are chats
// Apps on this box (email agent, classifiers, wiki sync) run their own SDK or `claude -p` sessions.
// Their transcripts stay in ~/.claude/projects because the usage leaderboard bills the owner from
// there, so hiding them by folder (extraUsers) would also move the billing. Instead a transcript is a
// chat when it is an interactive terminal tab (entrypoint "cli"), has no entrypoint (older CLI), or
// its session id was started by this runner (recorded here at init, forks included). A missing list
// is seeded with every existing transcript (app-sessions.ts).
let appSessions: Set<string> | null = null;
let appSessionsFile = "";
function loadAppSessions(ctx: AppCtx): Set<string> {
  if (appSessions) return appSessions;
  appSessionsFile = join(dirname(ctx.mcpFile), "claude-app-sessions.json"); // beside the other claude-app-* state
  appSessions = readOrSeedAppSessions(appSessionsFile, ctx.dataDir);
  onAppSession((id) => {
    const s = loadAppSessions(ctx);
    if (s.has(id)) return;
    s.add(id);
    try { writeFileSync(appSessionsFile, JSON.stringify([...s])); } catch (e) { console.error("[app-sessions] write failed:", e); }
  });
  return appSessions;
}
// #region spawned chats — claude-spawn starts an ordinary /app chat (POST /sessions/spawn)
// Until 2026-11-21 a spawn was a terminal tab in tmux. The chat page listed it and, on a typed
// message, resumed its id in a second process. Now the server owns the only process from the start.
// id -> spawn name, kept so a resume (restart-wake, a reopen) runs with CLAUDE_SPAWNED_TAB again.
let spawned: Record<string, string> | null = null;
const spawnedFile = (ctx: AppCtx) => join(dirname(ctx.mcpFile), "claude-app-spawned.json"); // beside the other claude-app-* state
function loadSpawned(ctx: AppCtx): Record<string, string> {
  if (spawned) return spawned;
  spawned = {};
  try { const o: unknown = JSON.parse(readFileSync(spawnedFile(ctx), "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) spawned = o as Record<string, string>; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[app-spawned] read failed:", e); }
  return spawned;
}
export function startSpawned(ctx: AppCtx, o: { prompt: string; cwd: string; name?: unknown; model?: string }): { id: string; name: string } {
  loadAppSessions(ctx); // registers the hook that lists this chat
  ensureModelChoices(ctx);
  const name = spawnName(o.name);
  const conv = getOrCreate(null, { cwd: o.cwd, model: o.model, spawnName: name, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile });
  const m = loadSpawned(ctx);
  m[conv.id] = name;
  try { writeFileSync(spawnedFile(ctx), JSON.stringify(m)); } catch (e) { console.error("[app-spawned] write failed:", e); }
  tlog("accept", { route: "spawn", conv: conv.id, name, chars: o.prompt.length, cwd: o.cwd });
  void conv.run(o.prompt, undefined, false); // a brief is not a person typing: it renders as a notice
  return { id: conv.id, name };
}
// #endregion

function isChat(id: string, entry: string | null | undefined, ctx: AppCtx): boolean {
  return !entry || entry === "cli" || loadAppSessions(ctx).has(id);
}
// #endregion

// #region favorites (starred conversations) — server-side, shared across the owner's devices
let favSet: Set<string> | null = null;
async function loadFavs(file: string): Promise<Set<string>> {
  if (favSet) return favSet;
  try { const arr = JSON.parse(await Bun.file(file).text()); favSet = new Set(Array.isArray(arr) ? arr.map(String) : []); }
  catch { favSet = new Set(); }
  return favSet;
}
async function saveFavs(file: string) { if (favSet) await Bun.write(file, JSON.stringify([...favSet])); }
// #endregion

// #region read markers (per-conversation lastRead ms) — server-side so unread state syncs across
// devices. Reading a chat on the phone clears its unread dot on the laptop, instead of every device
// keeping its own localStorage marker and lighting up phantom unreads on the others.
let readMap: Record<string, number> | null = null;
async function loadReads(file: string): Promise<Record<string, number>> {
  if (readMap) return readMap;
  try { const o = JSON.parse(await Bun.file(file).text()); readMap = o && typeof o === "object" ? o : {}; }
  catch { readMap = {}; }
  return readMap!;
}
async function saveReads(file: string) { if (readMap) await Bun.write(file, JSON.stringify(readMap)); }
// #endregion

// #region AI conversation titles — a short Haiku summary instead of the first line of the message.
// Generated once per conversation (in the background off the list path) and cached server-side so it
// syncs across devices and never regenerates. A user rename still wins over it.
const HIDDEN_TAG = /\s*<(voice-mode|turn-context|title-request)>[\s\S]*?<\/\1>\s*/g; // mirror app-runner's HIDDEN_STRIP
let autoTitleMap: Record<string, string> | null = null;
const titleInFlight = new Set<string>();
async function loadAutoTitles(file: string): Promise<Record<string, string>> {
  if (autoTitleMap) return autoTitleMap;
  try { const o = JSON.parse(await Bun.file(file).text()); autoTitleMap = o && typeof o === "object" ? o : {}; }
  catch { autoTitleMap = {}; }
  return autoTitleMap!;
}
async function saveAutoTitles(file: string) { if (autoTitleMap) await Bun.write(file, JSON.stringify(autoTitleMap)); }

// Effective sidebar title: a user rename wins, then the cached AI title, then the CLI summary, then
// the stripped first line. Never null for a conversation that has any user text.
function pickTitle(id: string, meta: { title: string | null; first?: string | null; aiTitle?: string | null }, titles: Record<string, string>, autos: Record<string, string>): string | null {
  return titles[id] || readLaunchContext(id)?.options.handoffTitle || [meta.aiTitle, autos[id], meta.title].find(title => title && !isAttachmentTitle(title)) || (meta.first ? chatTitle(meta.first) : null);
}
// #endregion (title generation now rides the first turn inline; see app-runner TITLE_DIRECTIVE)

// #region custom titles (renamed conversations) — server-side map, syncs across devices
let titleMap: Record<string, string> | null = null;
async function loadTitles(file: string): Promise<Record<string, string>> {
  if (titleMap) return titleMap;
  try { const o = JSON.parse(await Bun.file(file).text()); titleMap = o && typeof o === "object" ? o : {}; }
  catch { titleMap = {}; }
  return titleMap;
}
async function saveTitles(file: string) { if (titleMap) await Bun.write(file, JSON.stringify(titleMap)); }
// #endregion

const enc = (s: string) => encodeURIComponent(s);

// A finished sign-in only stores the token; every running chat still holds the server as needs-auth
// until it reconnects, so the status and the red dot stayed stale. Reconnect it everywhere.
async function reconnectEverywhere(name: string): Promise<string[]> {
  const errors: string[] = [];
  for (const c of runningConversations()) { try { await c.mcpReconnect(name); } catch (e: any) { errors.push(String(e?.message || e)); } }
  return errors;
}

// MCP sign-ins in flight, by the OAuth state in their URL: which chat started it, for which server.
// In memory: a restart drops them, and the sign-in is simply started again.
const mcpAuthPending = new Map<string, { conv: string; name: string; at: number }>();
const mcpAuthLast = new Map<string, string>(); // server name -> chat of its latest sign-in (pasted-URL path)

function jsonRes(body: unknown, ctx: AppCtx, req: Request, status = 200) {
  return Response.json(body, { status, headers: { ...ctx.cors(req), "Cache-Control": "no-store" } });
}

// #region conversation listing (scans the same .jsonl store as the terminal history)
interface ConvRow { sessionId: string; title: string; cwd: string | null; mtime: number; project: string }

// A conversation's "last activity" is the timestamp of its last user/assistant message — NOT the
// file's mtime. An idle Claude Code session keeps rewriting trailing bookkeeping entries
// (stop_hook_summary / turn_duration / away_summary) into its transcript, which bumps the file mtime
// (and only the mtime — same size, no new message) long after the real conversation ended. Trusting
// mtime made those idle sessions float to the top, group under "Today", and read as permanently
// unread. So for recently-touched files we read the tail and recover the real last-message time;
// older files (never touched again once their session ended) keep their mtime, which already matches.
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const activityCache = new Map<string, { size: number; ts: number }>();

async function lastActivityMs(path: string, size: number, fallbackMtimeMs: number): Promise<number> {
  // Cache by (path,size): an idle bump doesn't change the size, so subsequent polls are free.
  const cached = activityCache.get(path);
  if (cached && cached.size === size) return cached.ts;
  let ts = 0;
  try {
    // The last real message sits just before the small trailing bookkeeping entries, so a bounded
    // tail is enough. The slice may begin mid-line; scanning from the end skips that partial line.
    const start = Math.max(0, size - 262144);
    const text = await Bun.file(path).slice(start).text();
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let o: any; try { o = JSON.parse(line); } catch { continue; }
      if ((o.type === "user" || o.type === "assistant") && o.timestamp) {
        const t = Date.parse(o.timestamp);
        if (t) { ts = t; break; }
      }
    }
  } catch {}
  if (!ts) ts = fallbackMtimeMs; // no parseable message in the tail — fall back to the file clock
  activityCache.set(path, { size, ts });
  return ts;
}

async function listConversations(ctx: AppCtx): Promise<{ path: string; sessionId: string; project: string; mtime: number }[]> {
  const rows: { path: string; sessionId: string; project: string; mtime: number; size: number; statMtime: number }[] = [];
  let projects: string[] = [];
  try { projects = readdirSync(ctx.dataDir); } catch {}
  for (const project of projects) {
    if (project.startsWith("-tmp-")) continue; // scratch/ephemeral cwds
    const pdir = join(ctx.dataDir, project);
    // Skip whole agent/automation project dirs (billed to a non-owner extraUser). This is the same
    // exclusion the terminal /history drawer already applies, mirrored here for the chat app.
    if (ctx.hideProjectDirs.some((d) => pdir === d || pdir.startsWith(d + "/"))) continue;
    let files: string[] = [];
    try { files = readdirSync(pdir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const p = join(pdir, f);
      let st; try { st = statSync(p); } catch { continue; }
      rows.push({ path: p, sessionId: f.slice(0, -6), project, mtime: st.mtimeMs, size: st.size, statMtime: st.mtimeMs });
    }
  }
  // Only recently-touched files can be misdated by an idle bump (bumps move mtime forward, never
  // back), so only those need a tail read; the rest keep their mtime. Cache-misses read in parallel.
  const now = Date.now();
  await Promise.all(rows.map(async (r) => {
    if (now - r.statMtime < RECENT_MS) r.mtime = await lastActivityMs(r.path, r.size, r.statMtime);
  }));
  const all = [...rows, ...(!codexOff(ctx) ? await listCodexConversations() : []), ...(!ctx.guest ? listHandoffs() : [])];
  all.sort((a, b) => b.mtime - a.mtime);
  const delegated = delegationIndex().children;
  const continued = continuedChatIds(new Set(all.map(row => row.sessionId)));
  return all.filter(row => !delegated.has(row.sessionId) && !continued.has(row.sessionId));
}

// Pull a title + cwd from a transcript. Cached on size+mtime: the conversations list calls this
// for up to 40 files on every refresh and the conversation route on every delta fetch, and each
// call read and JSON-parsed the whole file (see the replay cache note in app-runner.ts for what
// that churn did to the process). One small object per file, so no bound is needed. Handoff and
// Codex rows and the launch-context model override are read fresh, outside the cache.
type ConvMeta = { title: string | null; cwd: string | null; first?: string | null; aiTitle?: string | null; entry?: string | null; model?: string; settings?: SessionSettings };
const metaCache = new Map<string, { size: number; mtimeMs: number; meta: ConvMeta }>();
async function convMeta(path: string): Promise<ConvMeta> {
  const h = handoffAtPath(path);
  if (h) return { title: h.title, cwd: h.cwd, model: h.model };
  if (isCodexTranscriptPath(path)) { const m = codexMeta(path); return { ...m, model: readLaunchContext(basename(path, ".jsonl"))?.options.model || m.model }; }
  let size = -1, mtimeMs = -1;
  try { const st = statSync(path); size = st.size; mtimeMs = st.mtimeMs; } catch {}
  const hit = metaCache.get(path);
  let meta: ConvMeta;
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) meta = hit.meta;
  else { meta = await readConvMeta(path); if (size >= 0) metaCache.set(path, { size, mtimeMs, meta }); }
  return { ...meta, model: readLaunchContext(basename(path, ".jsonl"))?.options.model || meta.model };
}
async function readConvMeta(path: string): Promise<ConvMeta> {
  let model: string | undefined;
  let title: string | null = null;
  let cwd: string | null = null;
  let first: string | null = null;      // stripped first user text, for the fallback title + AI-title seed
  let aiTitle: string | null = null; // the <title> the first assistant reply emits
  let entry: string | null = null;   // entrypoint of the first user row: "cli" tab, "sdk-ts"/"sdk-cli" program
  let text: string;
  try { text = await Bun.file(path).text(); } catch { return { title, cwd, first, aiTitle, entry }; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: any; try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && o.cwd) cwd = o.cwd;
    if (typeof o.message?.model === "string") model = o.message.model;
    if (!entry && o.type === "user" && o.entrypoint) entry = String(o.entrypoint);
    if (o.type === "summary" && o.summary) { title = String(o.summary).slice(0, 100); }
    if (!first && o.type === "user" && o.message) {
      const c = o.message.content;
      let txt = typeof c === "string" ? c : Array.isArray(c) ? c.map((b: any) => (b?.type === "text" ? b.text : "")).join("") : "";
      txt = txt.replace(HIDDEN_TAG, "").trim(); // drop the appended <turn-context>/<voice-mode> block
      if (txt && !txt.startsWith("<")) first = txt.slice(0, 16000);
    }
    // A first message a hook blocked has no user row: its text is in the block record.
    if (!first && o.type === "system") { const txt = hookBlockedPrompt(o); if (txt) first = txt.replace(/\s+/g, " ").slice(0, 400); }
    if (!aiTitle && o.type === "assistant" && o.message) {
      const c = o.message.content;
      const txt = Array.isArray(c) ? c.map((b: any) => (b?.type === "text" ? b.text : "")).join("") : (typeof c === "string" ? c : "");
      const m = txt.match(/<title>([\s\S]*?)<\/title>/i); // the hidden title the first reply opens with
      if (m && m[1].trim()) aiTitle = m[1].replace(/\s+/g, " ").trim().slice(0, 80);
    }
  }
  return { title, cwd, first, aiTitle, entry, model };
}

function findTranscript(ctx: AppCtx, sessionId: string): { path: string; project: string } | null {
  if (!/^[A-Za-z0-9-]{6,}$/.test(sessionId)) return null;
  if (sessionId.startsWith("codex-")) return codexOff(ctx) ? null : findCodexTranscript(sessionId);
  if (sessionId.startsWith("handoff-")) return ctx.guest ? null : findHandoff(sessionId);
  let projects: string[] = [];
  try { projects = readdirSync(ctx.dataDir); } catch { return null; }
  for (const project of projects) {
    const p = join(ctx.dataDir, project, sessionId + ".jsonl");
    try { statSync(p); return { path: p, project }; } catch {}
  }
  return null;
}
// #endregion

// #region turn logging
// One line per turn transition, keyed by the client-generated `cid`, so a stalled turn can be traced
// end to end in the journal: an "accept" with no matching "done" is a turn the server took and never
// finished, and an accept+done with the user still seeing nothing is a delivery (SSE) problem instead.
// Without this a stall left no trace anywhere and could only be guessed at from the client.
function tlog(event: string, fields: Record<string, unknown>): void {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") parts.push(`${k}=${v}`);
  console.log(`[turn] ${event}${parts.length ? " " + parts.join(" ") : ""}`);
}
const shortCid = (c: unknown) => (typeof c === "string" && c ? c.slice(0, 8) : "none");
// #endregion

// #region SSE
// Bound every stream's lifetime. A browser that goes away without closing cleanly leaves a
// subscriber that never gets cancel(), and the keepalive enqueue does NOT throw on a dead socket, so
// nothing detects it. Bun's 10s default idleTimeout used to reap those by accident; raising it to
// stop the reconnect churn removed the only reaper, and one night produced 409 stream opens against
// 275 closes, one conversation up to 116 listeners (every event written 116 times) and conversations
// that were never reaped because hasSubscribers() never went false. Closing on a timer bounds a leak
// to one cycle: EventSource reconnects by itself after `retry`, and subscribeSince() hands back the
// gap, which is exactly the resume path any dropped connection already uses.
const MAX_STREAM_MS = 3 * 60_000; // was 10 min. Behind Zoraxy a client's leaked subscriber only reaps on THIS timer (cancel/abort never fire), so at any reconnect rate the pile = rate x lifetime; 3 min keeps it small while the resume cursor makes the extra reconnects invisible.

// Every open stream also hears that the chat list changed (a chat was created), so each screen with
// a chat open refreshes its sidebar at once. Not a conversation event: not logged, no _seq.
const listListeners = new Set<() => void>();
function notifyListChanged() { for (const fn of listListeners) { try { fn(); } catch {} } }

function sseStream(conv: ReturnType<typeof getOrCreate>, ctx: AppCtx, req: Request, fromNow = false): Response {
  let unsub = () => {};
  let onList: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let life: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (ping) { clearInterval(ping); ping = null; }
    if (life) { clearTimeout(life); life = null; }
    if (onList) { listListeners.delete(onList); onList = null; }
    unsub(); unsub = () => {};
  };
  // EventSource replays its own last id on an automatic reconnect. The URL can't change between
  // retries, so a `tail=1` stream used to come back asking for future events only and silently drop
  // everything emitted while the socket was down. With the id echoed on every event we can hand back
  // exactly the gap instead. The client already ignores any _seq it has seen, so this can't duplicate.
  // Where to resume from, in order of trust: the browser's own Last-Event-ID (an automatic retry of
  // the same socket), then the client's `since` cursor IF it belongs to this log's epoch. A fresh
  // EventSource sends no Last-Event-ID, which is why a deliberate reconnect used to lose every event
  // emitted while the socket was down: the client knew its cursor and never sent it. A cursor from a
  // different epoch means the runner restarted; the client is told to reload rather than fold a tail
  // onto history that this log never saw.
  const url = new URL(req.url);
  const lastIdRaw = parseInt(req.headers.get("last-event-id") || "", 10);
  const sinceRaw = parseInt(url.searchParams.get("since") || "", 10);
  const epochParam = url.searchParams.get("epoch") || "";
  const sameEpoch = epochParam === conv.epoch;
  const resync = !!epochParam && !sameEpoch;
  // Client socket id: a reconnect carrying the same one replaces its own stale subscriber (see addSub).
  const clRaw = url.searchParams.get("cl") || "";
  const clientKey = /^[A-Za-z0-9_-]{1,64}$/.test(clRaw) ? clRaw : undefined;
  const resumeFrom = Number.isInteger(lastIdRaw) && lastIdRaw >= 0 ? lastIdRaw
    : sameEpoch && Number.isInteger(sinceRaw) && sinceRaw >= -1 ? sinceRaw
    : null;
  const stream = new ReadableStream({
    start(controller) {
      const enc2 = new TextEncoder();
      const write = (e: AppEvent) => {
        const seq = (e as { _seq?: number })._seq;
        const id = typeof seq === "number" ? `id: ${seq}\n` : "";
        try { controller.enqueue(enc2.encode(`${id}data: ${JSON.stringify(e)}\n\n`)); } catch {}
      };
      controller.enqueue(enc2.encode(`retry: 3000\n\n`));
      // First frame: which log this is and its current cursor, so the client can resume exactly next
      // time, and whether its cursor was stale. Not logged, no _seq.
      write({ t: "hello", epoch: conv.epoch, seq: conv.seq, resync });
      write(conv.statusEvent()); // current phase straight away, not whenever it next changes
      tlog("stream-open", { conv: conv.id, cl: clientKey ?? "-", ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "-", tail: fromNow ? 1 : 0, resume: resumeFrom ?? undefined, epoch: epochParam ? (sameEpoch ? "same" : "stale") : undefined, busy: conv.busy ? 1 : 0 });
      // Tear this stream down. Both the abort and the lifetime paths close the controller themselves,
      // so cancel() never runs and would not log the close; log it here or the open/close counter goes
      // blind, which is the metric this whole problem was found with. `evicted` is the runner dropping
      // the oldest subscriber when a conversation piles past its cap; `replaced` is the same client socket reconnecting.
      const shut = (why: string) => { tlog("stream-close", { conv: conv.id, cl: clientKey ?? "-", why, busy: conv.busy ? 1 : 0 }); cleanup(); try { controller.close(); } catch {} };
      // replays the gap (resume), this run's buffer (fromNow=false), or nothing — then live. A stale
      // epoch streams future-only: the client is about to reload the whole thing anyway. evict lets
      // the runner shut THIS stream when the conversation exceeds its subscriber cap.
      unsub = resumeFrom != null ? conv.subscribeSince(write, resumeFrom, (why) => shut(why || "evicted"), clientKey) : conv.subscribe(write, fromNow || resync, (why) => shut(why || "evicted"), clientKey);
      // Heartbeat as a DATA frame. It used to be an SSE comment, which EventSource never surfaces to
      // JavaScript, so the client could not tell a quiet stream from a dead one and guessed with a
      // timer. If the client is gone the enqueue throws (caught) and the stream is torn down.
      ping = setInterval(() => { try { controller.enqueue(enc2.encode(`data: {"t":"hb"}\n\n`)); } catch { cleanup(); } }, 15_000);
      onList = () => { try { controller.enqueue(enc2.encode(`data: {"t":"convs"}\n\n`)); } catch { cleanup(); } };
      listListeners.add(onList);
      // Bun aborts the request signal when it notices the client is gone (covers what cancel misses).
      try { req.signal.addEventListener("abort", () => shut("abort"), { once: true }); } catch { /* no signal on this runtime */ }
      // Retire the stream on schedule so a socket we cannot prove is dead cannot leak forever.
      life = setTimeout(() => shut("expired"), MAX_STREAM_MS);
    },
    cancel() { tlog("stream-close", { conv: conv.id, busy: conv.busy ? 1 : 0 }); cleanup(); },
  });
  return new Response(stream, {
    headers: { ...ctx.cors(req), "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}
// #endregion

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png", ".woff2": "font/woff2" };

// The effort levels the CLI accepts. "max" is session-scoped — the CLI applies it for the rest of
// the session and never writes it to a settings file, which is why it is offered here at all.
const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

// The effort levels this instance accepts: all of them, or up to cfg.appMaxEffort.
const effortAllowed = (ctx: AppCtx, lv: string) =>
  EFFORT_LEVELS.includes(lv) && (!ctx.maxEffort || EFFORT_LEVELS.indexOf(lv) <= EFFORT_LEVELS.indexOf(ctx.maxEffort));

// Read a settings blob off a request body into the whitelisted shape. Same four keys the
// /app/api/settings route accepts; anything else in the body is dropped rather than forwarded into
// Claude Code's flag settings layer. Returns undefined when there is nothing usable, so a new
// conversation with no chosen effort gets no `settings` option at all.
function sessionSettingsFrom(raw: unknown, ctx: AppCtx): SessionSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const b = raw as Record<string, unknown>;
  const out: SessionSettings = {};
  if (typeof b.effortLevel === "string" && effortAllowed(ctx, b.effortLevel)) out.effortLevel = b.effortLevel as SessionSettings["effortLevel"];
  if (typeof b.advisorModel === "string" && b.advisorModel && !(ctx.guest && GUEST_BLOCKED.test(b.advisorModel))) out.advisorModel = b.advisorModel.slice(0, 64);
  if (typeof b.fastMode === "boolean") out.fastMode = b.fastMode;
  if (typeof b.alwaysThinkingEnabled === "boolean") out.alwaysThinkingEnabled = b.alwaysThinkingEnabled;
  return Object.keys(out).length ? out : undefined;
}

export async function appRoutes(req: Request, path: string, ctx: AppCtx): Promise<Response | null> {
  ensureModelChoices(ctx);
  loadAppSessions(ctx); // registers the init hook before any chat can start
  try { return await handleAppRoutes(req, path, ctx); }
  catch (error: any) { return jsonRes({ error: String(error?.message || "Request failed") }, ctx, req, 400); }
}

async function handleAppRoutes(req: Request, path: string, ctx: AppCtx): Promise<Response | null> {
  // normalize: allow both /app* (router, no strip) and a stray /_ct/app* (prefix strip)
  if (path.startsWith("/_ct/app")) path = path.slice(4);
  if (path !== "/app" && !path.startsWith("/app/")) return null;

  // CORS preflight
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...ctx.cors(req), "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });

  // Everything below requires the owner.
  if (!ctx.allowed(req)) return new Response("Forbidden", { status: 403, headers: ctx.cors(req) });

  // --- SPA shell + assets ---
  if (req.method === "GET" && (path === "/app" || path === "/app/")) {
    const f = Bun.file(join(ctx.publicDir, "app", "index.html"));
    if (await f.exists()) return new Response(f, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    return new Response("chat app not built yet", { status: 503 });
  }
  if (req.method === "GET" && path.startsWith("/app/assets/")) {
    const rel = path.slice("/app/assets/".length);
    if (rel.includes("..")) return new Response("Not Found", { status: 404 });
    const f = Bun.file(join(ctx.publicDir, "app", "assets", rel));
    if (await f.exists()) {
      const dot = rel.lastIndexOf(".");
      // filenames are content-hashed by app/build.ts, so a given URL never changes content
      return new Response(f, { headers: { "Content-Type": MIME[rel.slice(dot).toLowerCase()] || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" } });
    }
    return new Response("Not Found", { status: 404 });
  }

  // Build id the client polls to detect a new deploy (read fresh each call, so a rebuild
  // alone ships an update — no service restart needed).
  if (req.method === "GET" && path === "/app/api/version") {
    let v = "dev";
    try { v = (await Bun.file(join(ctx.publicDir, "app", "version.txt")).text()).trim() || "dev"; } catch {}
    return new Response(v, { headers: { ...ctx.cors(req), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }

  // --- API ---
  // Plans: Shared (the injected or logged-in token) plus any number of connected plans. Each chat runs
  // on its own; `plan` here is the selection, the plan a new chat starts on.
  const planBody = () => ({
    plans: [{ id: "shared", label: "Shared" }, ...readPlans().map((p) => ({ id: p.id, label: p.name, login: isLoginPlan(p.id) }))],
    plan: readPlan(), signin: signinMode(),
  });
  const planErr = (error: string) => jsonRes({ error }, ctx, req, 400);
  if (req.method === "GET" && path === "/app/api/plan") return jsonRes(planBody(), ctx, req);
  if (req.method === "POST" && path === "/app/api/plan") {
    let b: any = {}; try { b = await req.json(); } catch {}
    if (typeof b.plan !== "string") return planErr("Bad plan");
    // A pick changes the selection, and with `id` that chat: from its next turn (app-runner setPlanChoice).
    const err = setPlan(b.plan);
    if (err) return planErr(err);
    if (typeof b.id === "string" && /^[A-Za-z0-9-]{6,}$/.test(b.id)) {
      get(b.id)?.setPlanChoice(b.plan);
      savePlanChoice(b.id, usablePlan(b.plan));
    }
    return jsonRes(planBody(), ctx, req);
  }
  // A connected plan's own 5-hour and weekly limits: ?plan=<id> (the open chat's), else the selection.
  if (req.method === "GET" && path === "/app/api/plan/usage") {
    const asked = new URL(req.url).searchParams.get("plan");
    const id = asked ? usablePlan(asked) : readPlan();
    if (id === "shared") return jsonRes({ plan: "shared" }, ctx, req);
    const name = planName(id) ?? "Plan";
    if (!isLoginPlan(id)) return jsonRes({ plan: id, name, error: "Plan limits unavailable" }, ctx, req);
    const u = getPlanUsage(id);
    return jsonRes(u ? { plan: id, name, fiveHour: u.fiveHour, sevenDay: u.sevenDay } : { plan: id, name, pending: true }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/plan/signin" && signinMode() === "flow") {
    const url = await startSignin();
    return url ? jsonRes({ url }, ctx, req) : planErr("Sign-in failed");
  }
  if (req.method === "POST" && path === "/app/api/plan/signin/code" && signinMode() === "flow") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const r = typeof b.code === "string" ? await finishSignin(b.code) : { error: "Code not accepted" };
    return "error" in r ? planErr(r.error) : jsonRes({ ...planBody(), added: r.id }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/plan/token") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const t = typeof b.token === "string" ? b.token.trim() : "";
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(t) || !(await validateToken(t))) return planErr("Token rejected");
    const r = addPlan(defaultName(), t);
    return "error" in r ? planErr(r.error) : jsonRes({ ...planBody(), added: r.id }, ctx, req);
  }
  const planRoute = /^\/app\/api\/plan\/([a-z0-9]{8})$/.exec(path);
  if (planRoute && req.method === "PATCH") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const err = renamePlan(planRoute[1], b.name);
    return err ? planErr(err) : jsonRes(planBody(), ctx, req);
  }
  if (planRoute && req.method === "DELETE") {
    cancelSignin();
    const err = removePlan(planRoute[1]);
    if (!err) dropPlanUsage(planRoute[1]);
    return err ? planErr(err) : jsonRes(planBody(), ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/models") {
    // Prefer the CLI's live supported-models menu, then ADD anything this box is configured to
    // offer that the menu left out. Upstream replaced the config list outright, but the CLI menu
    // only lists Default/Sonnet/Opus/Haiku plus whichever model happens to be selected right now —
    // so a configured model (Fable) vanished from the app the moment it stopped being the default.
    // Config entries are the operator saying "offer this here", so they always survive.
    //
    // The dedupe key has to survive both suffixes the CLI uses, or a configured model comes back as
    // a second row for a model already in the menu: "[1m]" on a long-context id, and the -YYYYMMDD
    // date the CLI reports for a pinned model. claude-haiku-4-5 vs claude-haiku-4-5-20251001 is why
    // the picker listed Haiku twice.
    const bare = (v?: string) => String(v || "").replace(/\[1m\]$/, "").replace(/-\d{8}$/, "");
    let models = ctx.models, moreModels = ctx.moreModels;
    let commands: unknown[] = [], agents: unknown[] = [];
    try {
      const caps = await getCapabilities();
      commands = caps.commands; agents = caps.agents;
      const dyn = caps.models;
      if (dyn.length) {
        const seen = new Set(dyn.flatMap((m) => [bare(m.id), bare(m.resolvedModel)]));
        const survives = (m: { id: string }) => !seen.has(bare(m.id));
        // Keep the operator's two tiers. appModels are the ones worth a row in the popup; the
        // appMoreModels leftovers stay behind "Other versions…" instead of padding the main menu.
        models = [...dyn, ...ctx.models.filter(survives)];
        moreModels = ctx.moreModels.filter(survives);
      }
    } catch { /* keep config fallback */ }
    if (ctx.guest) {
      // "default" and the bare aliases resolve to whatever the CLI picks (Opus), so a guest menu
      // carries only concrete ids, with the configured default first. The client starts a new
      // chat on models[0].
      const ok = (m: { id: string; resolvedModel?: string }) => !GUEST_BLOCKED.test(m.id) && !GUEST_BLOCKED.test(m.resolvedModel || "") && m.id !== "default";
      models = models.filter(ok);
      moreModels = moreModels.filter(ok);
      const d = ctx.defaultModel;
      if (d) models = [...models.filter((m) => m.id === d), ...(models.some((m) => m.id === d) ? [] : [{ id: d, label: d }]), ...models.filter((m) => m.id !== d)];
    }
    if (ctx.maxEffort) {
      // The client offers every level when a row lists none (and assumes effort for a 5-family
      // config row), so each such row gets an explicit list that stops at the ceiling.
      const cap = (m: any) => (m.supportedEffortLevels || m.supportsEffort || /-5(-|$)/.test(m.id) ? { ...m, supportedEffortLevels: (m.supportedEffortLevels || EFFORT_LEVELS).filter((lv: string) => effortAllowed(ctx, lv)) } : m);
      models = models.map(cap);
      moreModels = moreModels.map(cap);
    }
    models = models.map((m) => ({ ...m, provider: "claude" as const }));
    moreModels = moreModels.map((m) => ({ ...m, provider: "claude" as const }));
    if (!codexOff(ctx)) {
      try {
        let codex = await getCodexModels();
        if (ctx.guest) codex = codex.filter((m) => ctx.codexModels!.includes(m.id));
        if (ctx.maxEffort) codex = codex.map((m) => ({ ...m, supportedEffortLevels: (m.supportedEffortLevels || []).filter((lv) => effortAllowed(ctx, lv)) }));
        models = [...models, ...codex];
      } catch {}
    }
    // The default model a NEW chat starts on, on a device that has not picked one: the user's CLI
    // default from ~/.claude/settings.json, so one setting drives the terminal and the app. A guest
    // instance uses its configured appDefaultModel instead (its menu already leads with it).
    let defaultModel: string | undefined = ctx.guest ? ctx.defaultModel : undefined;
    if (!ctx.guest) { try { const st = JSON.parse(await Bun.file(join(ctx.claudeDir, "settings.json")).text()); if (typeof st?.model === "string" && st.model) defaultModel = st.model; } catch { /* no settings */ } }
    return jsonRes({ guest: !!ctx.guest, noDelete: !!ctx.noDelete, board: !!ctx.board, sketch: !!ctx.sketchDir, inventory: !!ctx.inventoryFile, models, moreModels, defaultModel, commands, agents, defaultCwd: ctx.defaultCwd, voice: !!(ctx.sttUrl && (ctx.ttsUrl || ctx.elevenLabs)), dictation: !!ctx.sttUrl, voices: ctx.elevenLabs ? ctx.elevenLabs.voices : ctx.ttsUrl ? TTS_VOICES : [], defaultVoice: ctx.elevenLabs ? ctx.elevenLabs.voices[0].id : "af_heart" }, ctx, req);
  }

  // --- MCP server management (the tools the LLM can call in /app chats) ---
  // List persisted servers; if ?id=<session> names a LIVE conversation, also return its live
  // per-server status (connected / failed / needs-auth / pending / disabled) + tools.
  if (req.method === "GET" && path === "/app/api/mcp") {
    const servers = await loadMcp(ctx.mcpFile);
    const id = new URL(req.url).searchParams.get("id") || "";
    const live = id ? get(id) : undefined;
    // No running chat behind this view: any running chat answers for plugin and claude.ai servers,
    // whose sign-in state is the same in every chat.
    const from = live || runningConversations()[0];
    const status = from ? await from.mcpStatus() : [];
    return jsonRes({ servers, builtins: builtinMcpNames(), status, live: !!live }, ctx, req);
  }
  // Servers waiting on a sign-in, across every running chat (the dot on the Connections button).
  if (req.method === "GET" && path === "/app/api/mcp/attention") {
    const names = new Set<string>();
    for (const c of runningConversations()) for (const st of await c.mcpStatus()) if (st.status === "needs-auth") names.add(st.name);
    return jsonRes({ needsAuth: [...names] }, ctx, req);
  }
  // Start a server's sign-in: { name, id? }. Answers with the URL to open. The redirect comes back
  // to /app/mcp-callback on this same origin; a provider that refuses a custom redirect falls back
  // to the CLI's localhost one (redirectScheme "localhost"), and then the browser's final address
  // is pasted back through /app/api/mcp/auth/callback.
  if (req.method === "POST" && path === "/app/api/mcp/auth") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const conv = (b.id ? get(String(b.id)) : undefined) || runningConversations()[0];
    if (!conv) return jsonRes({ error: "no running chat" }, ctx, req, 409);
    const origin = req.headers.get("origin") || (req.headers.get("x-forwarded-host") ? `${req.headers.get("x-forwarded-proto") || "https"}://${req.headers.get("x-forwarded-host")}` : "");
    try {
      const r = await conv.mcpAuthenticate(name, origin ? `${origin}/app/mcp-callback` : undefined);
      if (!r?.authUrl) return jsonRes({ error: "no sign-in URL", detail: r }, ctx, req, 502);
      const state = r.state || (() => { try { return new URL(r.authUrl).searchParams.get("state") || ""; } catch { return ""; } })();
      if (state) mcpAuthPending.set(state, { conv: conv.id, name, at: Date.now() });
      mcpAuthLast.set(name, conv.id);
      tlog("mcp-auth", { conv: conv.id, name, scheme: r.redirectScheme || "-", callback: r.callbackExpected ? 1 : 0 });
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 502); }
  }
  // The provider's redirect after a sign-in. Hands the whole URL to the chat that started the flow.
  if (req.method === "GET" && path === "/app/mcp-callback") {
    const u = new URL(req.url);
    const p = mcpAuthPending.get(u.searchParams.get("state") || "");
    const page = (title: string, ok: boolean) => new Response(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px system-ui;background:#1c1917;color:#e7e5e4;display:grid;place-items:center;height:100vh;margin:0"><div>${ok ? "&#10003; " : ""}${title}</div>${ok ? "<script>setTimeout(()=>window.close(),800)</script>" : ""}`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
    if (!p) return page("Sign-in expired", false);
    const conv = get(p.conv);
    if (!conv) return page("Chat closed", false);
    const fwdHost = req.headers.get("x-forwarded-host");
    const full = fwdHost ? `${req.headers.get("x-forwarded-proto") || "https"}://${fwdHost}${u.pathname}${u.search}` : req.url;
    try {
      await conv.mcpSubmitCallback(p.name, full);
      mcpAuthPending.delete(u.searchParams.get("state") || "");
      await reconnectEverywhere(p.name);
      tlog("mcp-auth-done", { conv: conv.id, name: p.name });
      return page(`${esc(p.name)} connected`, true);
    } catch (e: any) { return page(`Sign-in failed: ${esc(String(e?.message || e))}`, false); }
  }
  // The localhost fallback: { name, url } with the address the browser ended on.
  if (req.method === "POST" && path === "/app/api/mcp/auth/callback") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || ""), url = String(b.url || "");
    let state = ""; try { state = new URL(url).searchParams.get("state") || ""; } catch { return jsonRes({ error: "not a URL" }, ctx, req, 400); }
    const convId = mcpAuthPending.get(state)?.conv || mcpAuthLast.get(name);
    const conv = convId ? get(convId) : undefined;
    if (!conv) return jsonRes({ error: "no sign-in in progress" }, ctx, req, 409);
    try { await conv.mcpSubmitCallback(name, url); mcpAuthPending.delete(state); await reconnectEverywhere(name); return jsonRes({ ok: true }, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 502); }
  }
  // Reconnect one server in every running chat (after a claude.ai connector sign-in, which has no
  // callback to us): { name }.
  if (req.method === "POST" && path === "/app/api/mcp/reconnect") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const errors = await reconnectEverywhere(name);
    return jsonRes({ ok: !errors.length, errors }, ctx, req);
  }
  // Add or update a server: { name, config, applyTo? }. Takes effect on the next new chat; pass
  // applyTo=<id> to also push it live into that running conversation via setMcpServers.
  if (req.method === "POST" && path === "/app/api/mcp") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const res = await upsertServer(ctx.mcpFile, String(b.name || ""), b.config);
    if (!res.ok) return jsonRes({ error: res.error }, ctx, req, 400);
    let applied: unknown = null;
    if (b.applyTo) { const live = get(String(b.applyTo)); if (live) applied = await live.applyMcpServers(await mcpServersForQuery(ctx.mcpFile)); }
    return jsonRes({ ok: true, servers: res.servers, applied }, ctx, req);
  }
  // Remove a server by name: { name, applyTo? }.
  if (req.method === "POST" && path === "/app/api/mcp/delete") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const servers = await removeServer(ctx.mcpFile, name);
    let applied: unknown = null;
    if (b.applyTo) { const live = get(String(b.applyTo)); if (live) applied = await live.applyMcpServers(await mcpServersForQuery(ctx.mcpFile)); }
    return jsonRes({ ok: true, servers, applied }, ctx, req);
  }
  // Push the current persisted set live into a running conversation without restarting it.
  if (req.method === "POST" && path === "/app/api/mcp/apply") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const live = b.id ? get(String(b.id)) : undefined;
    if (!live) return jsonRes({ error: "no live conversation for id" }, ctx, req, 409);
    const applied = await live.applyMcpServers(await mcpServersForQuery(ctx.mcpFile));
    return jsonRes({ ok: true, applied }, ctx, req);
  }

  // Fix button: { id, name } restarts one server in a live chat and returns its fresh status.
  if (req.method === "POST" && path === "/app/api/mcp/reconnect") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const live = b.id ? get(String(b.id)) : undefined;
    if (!live) return jsonRes({ error: "no live conversation for id" }, ctx, req, 409);
    let error: string | undefined;
    try { await live.reconnectMcp(String(b.name || "")); } catch (e: any) { error = String(e?.message || e); }
    return jsonRes({ ok: !error, error, status: await live.mcpStatus() }, ctx, req);
  }
  // Paste-back sign-in. start { name } -> { url }; finish { name, callbackUrl, applyTo? } runs the
  // pasted localhost callback on the box, then reconnects the server in that chat.
  if (req.method === "POST" && path === "/app/api/mcp/signin/start") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    try { return jsonRes({ ok: true, ...(await startSignIn(name, (await loadMcp(ctx.mcpFile))[name])) }, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/mcp/signin/finish") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    try { await finishSignIn(name, String(b.callbackUrl || "")); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
    const live = b.applyTo ? get(String(b.applyTo)) : undefined;
    let error: string | undefined;
    if (live) { try { await live.reconnectMcp(name); } catch (e: any) { error = String(e?.message || e); } }
    return jsonRes({ ok: true, reconnectError: error, status: live ? await live.mcpStatus() : [] }, ctx, req);
  }

  // --- Memory management (~/.claude memory files) — all paths guarded to ~/.claude ---
  const msCtx: MemSkillCtx = { dataDir: ctx.dataDir, claudeDir: ctx.claudeDir };
  const spawnCtx: SpawnedCtx = { dataDir: ctx.dataDir, claudeDir: ctx.claudeDir };
  if (req.method === "GET" && path === "/app/api/memory") {
    return jsonRes({ projects: listMemory(msCtx) }, ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/memory/file") {
    const p = new URL(req.url).searchParams.get("path") || "";
    try { return jsonRes(await readMemory(msCtx, p), ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/memory/file") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try { const r = await writeMemory(msCtx, String(b.path || ""), String(b.content ?? "")); return jsonRes({ ok: true, ...r }, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // --- Skills management (~/.claude/skills) ---
  // Enable/disable is a disk toggle (SKILL.md <-> SKILL.md.disabled) so a live reloadSkills()
  // reflects it and every other (incl. plugin) skill is untouched.
  if (req.method === "GET" && path === "/app/api/skills") {
    return jsonRes({ skills: listSkills(msCtx) }, ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/skill") {
    const name = new URL(req.url).searchParams.get("name") || "";
    try { return jsonRes(await readSkill(msCtx, name), ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/skill") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try {
      const r = await writeSkill(msCtx, String(b.name || ""), String(b.content ?? ""), !!b.create);
      if (b.reloadId) { const live = get(String(b.reloadId)); if (live) await live.reloadSkills(); } // pick up the change live
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/skill/enabled") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try {
      const r = await setSkillEnabled(msCtx, String(b.name || ""), !!b.enabled);
      if (b.reloadId) { const live = get(String(b.reloadId)); if (live) await live.reloadSkills(); }
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // --- Spawned work (subagents / workflows / spawned tabs started BY a chat) ---
  // One list per conversation, and a reader that replays any single item into the same
  // normalized AppEvent array /app/api/conversation returns, so the UI reuses its renderer.
  // Every path is assembled from validated ids and guarded to ~/.claude/projects inside spawned.ts.
  if (req.method === "GET" && path === "/app/api/spawned") {
    const id = new URL(req.url).searchParams.get("id") || "";
    try {
      let r = await listSpawned(spawnCtx, id);
      if ("error" in r && r.error === "not found" && findTranscript(ctx, id))
        r = { sessionId: id, items: [], counts: { subagent: 0, workflow: 0, tab: 0 }, warnings: [] };
      if (!("error" in r)) {
        for (const child of delegationIndex().descendants(id)) {
          const transcript = findTranscript(ctx, child.id);
          if (!transcript) continue;
          const meta = await convMeta(transcript.path);
          const live = get(child.id);
          let bytes = 0, mtime = 0;
          try { const st = statSync(transcript.path); bytes = st.size; mtime = st.mtimeMs; } catch {}
          r.items.push({ key: `delegated:${child.id}`, kind: "subagent", label: (meta.aiTitle || meta.title || meta.first || child.model || "Delegated agent").slice(0, 160),
            detail: child.model || meta.model || null, toolUseId: null,
            status: live?.busy || live?.listPendingAsks().length ? "running" : "unknown", statusFrom: live?.busy ? "Agent is working" : "Open transcript for the agent's result",
            startedAt: null, endedAt: null, durationMs: null, mtime, bytes, hasTranscript: true, resultPreview: null });
          r.counts.subagent++;
        }
      }
      if ("error" in r) return jsonRes(r, ctx, req, r.error === "not found" ? 404 : 400);
      return jsonRes(r, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "GET" && path === "/app/api/spawned/transcript") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    const key = u.searchParams.get("key") || "";
    const sinceRaw = u.searchParams.get("since");
    const since = sinceRaw == null ? null : parseInt(sinceRaw, 10);
    try {
      if (key.startsWith("delegated:")) {
        const child = delegationIndex().descendants(id).find(row => `delegated:${row.id}` === key);
        const transcript = child && findTranscript(ctx, child.id);
        if (!child || !transcript) return jsonRes({ error: "not found" }, ctx, req, 404);
        const events = await replayAny(transcript.path);
        const meta = await convMeta(transcript.path);
        // Replayed streams can coalesce text blocks; always send a complete snapshot.
        return jsonRes({ sessionId: id, key, kind: "subagent", label: meta.aiTitle || meta.title || meta.first || "Delegated agent", detail: child.model || null,
          cwd: meta.cwd, events, delta: false, evTotal: events.length, truncated: false, bytes: statSync(transcript.path).size, synthesized: false, note: null }, ctx, req);
      }
      const r = await getSpawnedTranscript(spawnCtx, id, key, Number.isInteger(since as number) ? (since as number) : null);
      if ("error" in r) return jsonRes({ error: r.error }, ctx, req, r.status || 400);
      return jsonRes(r, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // #region wrapped: the yearly recap. The scan runs in its own process (wrapped-scan.ts); this only reads the result and starts it.
  if ((path === "/app/api/wrapped" || path.startsWith("/app/api/wrapped/")) && ctx.configPath) {
    const body = req.method === "POST" && path.endsWith("/seen") ? await req.json().catch(() => null) : undefined;
    const r = wrappedApi(req.method, new URL(req.url).searchParams, path.slice("/app/api/wrapped".length), ctx.configPath, { body });
    return jsonRes(r.body, ctx, req, r.status);
  }
  // #endregion

  // --- Voice mode proxies (owner-gated above). Forward to the loopback Whisper/Kokoro
  //     services so the mic audio + synthesized speech never leave the box unproxied. ---
  if (req.method === "POST" && path === "/app/api/stt") {
    if (!ctx.sttUrl) return jsonRes({ error: "stt not configured" }, ctx, req, 503);
    try {
      const body = await req.arrayBuffer(); // multipart form-data with the recorded clip
      const up = await fetch(ctx.sttUrl.replace(/\/$/, "") + "/transcribe", {
        method: "POST",
        headers: { "content-type": req.headers.get("content-type") || "application/octet-stream" },
        body,
      });
      const text = await up.text();
      return new Response(text, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "stt upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }
  // Live dictation: raw PCM16 chunks with a session id, running transcript back. Query string is
  // forwarded as-is (sid + final) so the STT service owns all the segmenting state.
  if (req.method === "POST" && path === "/app/api/stt/live") {
    if (!ctx.sttUrl) return jsonRes({ error: "stt not configured" }, ctx, req, 503);
    try {
      const u = new URL(req.url);
      const body = await req.arrayBuffer();
      const up = await fetch(ctx.sttUrl.replace(/\/$/, "") + "/live" + u.search, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
      });
      const text = await up.text();
      return new Response(text, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "stt upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }
  // Tidy a finished dictation: punctuation, filler, spoken commands, project names. Falls back to
  // the raw transcript on any failure, so the composer always ends up with the user's words.
  if (req.method === "POST" && path === "/app/api/stt/cleanup") {
    try {
      const b: any = await req.json();
      // Fired when the mic opens, not when it closes: the cleanup process is slow to start and fast
      // to answer, so it starts while the user is still speaking.
      if (b?.warm) { warmDictation(); return jsonRes({ ok: true }, ctx, req); }
      const raw = String(b?.text || "");
      if (!raw.trim()) return jsonRes({ text: "" }, ctx, req);
      const text = await cleanDictation(raw);
      return jsonRes({ text }, ctx, req);
    } catch (e: any) {
      return jsonRes({ error: "cleanup: " + (e?.message || e) }, ctx, req, 500);
    }
  }
  if (req.method === "POST" && path === "/app/api/tts" && ctx.elevenLabs) {
    const el = ctx.elevenLabs;
    try {
      const b = await req.json().catch(() => ({})) as { text?: string; voice?: string };
      // A voice id saved from the Kokoro picker (af_heart etc.) falls back to the first ElevenLabs voice.
      const voice = el.voices.some((v) => v.id === b.voice) ? b.voice! : el.voices[0].id;
      const up = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=pcm_24000`, {
        method: "POST",
        headers: { "content-type": "application/json", "xi-api-key": el.key },
        body: JSON.stringify({ text: b.text || "", model_id: el.model }),
      });
      if (!up.ok) { const t = await up.text(); return new Response(t, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json" } }); }
      // The players label every clip audio/wav, so wrap the raw 16-bit mono PCM in a WAV header.
      const pcm = new Uint8Array(await up.arrayBuffer());
      const wav = new Uint8Array(44 + pcm.length), v = new DataView(wav.buffer), rate = 24000;
      wav.set(new TextEncoder().encode("RIFF"), 0); v.setUint32(4, 36 + pcm.length, true);
      wav.set(new TextEncoder().encode("WAVEfmt "), 8); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      wav.set(new TextEncoder().encode("data"), 36); v.setUint32(40, pcm.length, true); wav.set(pcm, 44);
      return new Response(wav, { status: 200, headers: { ...ctx.cors(req), "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "tts upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }
  if (req.method === "POST" && path === "/app/api/tts") {
    if (!ctx.ttsUrl) return jsonRes({ error: "tts not configured" }, ctx, req, 503);
    try {
      const body = await req.arrayBuffer(); // {text, voice?, speed?}
      const up = await fetch(ctx.ttsUrl.replace(/\/$/, "") + "/speak", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!up.ok) { const t = await up.text(); return new Response(t, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json" } }); }
      return new Response(up.body, { status: 200, headers: { ...ctx.cors(req), "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "tts upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }

  if (req.method === "GET" && path === "/app/api/titles") {
    const t = await loadTitles(ctx.titlesFile);
    return jsonRes({ titles: t }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/title") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!id) return jsonRes({ error: "id required" }, ctx, req, 400);
    const t = await loadTitles(ctx.titlesFile);
    const title = String(b.title ?? "").trim().slice(0, 200);
    if (title) t[id] = title; else delete t[id]; // empty title clears the override
    await saveTitles(ctx.titlesFile);
    return jsonRes({ ok: true, title: t[id] || null }, ctx, req);
  }

  // Live context-window usage (for the pie + compaction hint). available:false when the chat isn't
  // live in memory or the SDK build lacks getContextUsage.
  if (req.method === "GET" && path === "/app/api/context") {
    const id = new URL(req.url).searchParams.get("id") || "";
    const conv = id ? get(id) : undefined;
    if (!conv) return jsonRes({ available: false }, ctx, req);
    const cu = await conv.contextUsage();
    if (!cu) return jsonRes({ available: false }, ctx, req);
    return jsonRes({ available: true, total: cu.total_tokens, max: cu.raw_max_tokens, percentage: cu.percentage, categories: cu.categories, overLimit: cu.over_limit || null }, ctx, req);
  }
  // Manually compact the live conversation (frees context). No-op if the chat isn't live.
  if (req.method === "POST" && path === "/app/api/compact") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (!conv) return jsonRes({ error: "no live conversation to compact" }, ctx, req, 400);
    conv.compact();
    return jsonRes({ ok: true }, ctx, req);
  }
  // Live per-conversation status (thinking / waiting-for-input) for the sidebar indicators.
  if (req.method === "GET" && path === "/app/api/statuses") {
    return jsonRes({ statuses: liveStatuses() }, ctx, req);
  }
  // Owner's rolling 5-hour output tokens + a link to the full usage page (terminal-side dashboard),
  // plus the claude.ai subscription rate-limit windows (the real "session limit" — 5-hour + weekly),
  // sourced live from the SDK /usage API. `subscription` is null until the first background fetch lands.
  if (req.method === "GET" && path === "/app/api/ration") return jsonRes(readRation() ?? { active: false }, ctx, req);
  if (req.method === "GET" && path === "/app/api/usage") {
    const u = ctx.ownerUsage?.();
    const subscription = getSubscriptionUsage();
    const activeUsers = ctx.activeUsers?.() ?? null;
    const warnPct = ctx.subscriptionWarnPct ?? 70;
    const codex = ctx.guest ? null : await getCodexUsage();
    return jsonRes({ ...(u ? { available: true, ...u } : { available: false }), subscription, codex, activeUsers, warnPct }, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/codex/usage") {
    if (ctx.guest) return jsonRes({ error: "Owner account required" }, ctx, req, 403);
    const usage = await getCodexUsageReady();
    const withShares = <T extends { resetsAt: string | null }>(win: T | null, seconds: number) => win ? { ...win, by_user: ctx.codexWindowShares?.(win.resetsAt, seconds) ?? null } : null;
    return jsonRes(usage ? { ...usage,
      fiveHour: withShares(usage.fiveHour, 5 * 3600),
      sevenDay: withShares(usage.sevenDay, 7 * 86400),
      windows: usage.windows?.map(win => withShares(win, (win.windowDurationMins || 0) * 60)),
    } : null, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/favorites") {
    const f = await loadFavs(ctx.favoritesFile);
    return jsonRes({ favorites: [...f] }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/favorites") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!id) return jsonRes({ error: "id required" }, ctx, req, 400);
    const f = await loadFavs(ctx.favoritesFile);
    if (b.fav) f.add(id); else f.delete(id);
    await saveFavs(ctx.favoritesFile);
    return jsonRes({ favorites: [...f] }, ctx, req);
  }

  // Read markers. GET returns the whole {id: lastReadMs} map; POST merges one or many, keeping the
  // MAX per id so the most-recent read on any device wins and a stale device can never un-read a chat.
  if (req.method === "GET" && path === "/app/api/reads") {
    return jsonRes({ reads: await loadReads(ctx.readsFile) }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/reads") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const m = await loadReads(ctx.readsFile);
    const incoming: Record<string, unknown> = (b && typeof b.reads === "object" && b.reads) ? b.reads
      : (b && b.id) ? { [String(b.id)]: b.at ?? Date.now() } : {};
    let changed = false;
    for (const [id, at] of Object.entries(incoming)) {
      const t = Number(at);
      if (!id || !Number.isFinite(t)) continue;
      if (t > (m[id] || 0)) { m[id] = t; changed = true; }
    }
    if (changed) await saveReads(ctx.readsFile);
    return jsonRes({ reads: m }, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/conversations") {
    // Paginated (infinite scroll). ?offset=N walks the mtime-sorted row list; ?limit caps the
    // page. Rows without a usable title are skipped, so nextOffset tracks rows CONSUMED (not
    // items emitted) and the client feeds it straight back for the next page.
    const url = new URL(req.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 40, 1), 100);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    const rows = await listConversations(ctx);
    const titles = await loadTitles(ctx.titlesFile);
    const autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
    const out: ConvRow[] = [];
    let i = offset;
    for (; i < rows.length && out.length < limit; i++) {
      const r = rows[i];
      const meta = await convMeta(r.path);
      if (ctx.historyHide.some((h) => (meta.cwd || "").startsWith(h))) continue;
      if (!isChat(r.sessionId, meta.entry, ctx) && !titles[r.sessionId]) continue; // another app's SDK run
      const title = pickTitle(r.sessionId, meta, titles, autoTitles);
      if (!title) continue;
      out.push({ sessionId: r.sessionId, title, cwd: meta.cwd, mtime: r.mtime, project: r.project, model: meta.model, provider: isCodexModel(meta.model) ? "codex" : "claude" } as ConvRow);
    }
    const hasMore = i < rows.length;
    // A chat exists from the moment its first message is sent: until its transcript has a title of
    // its own, the first page lists it under that message.
    if (offset === 0) {
      const present = new Set(out.map((o) => o.sessionId));
      for (const c of startedChats()) {
        if (present.has(c.id) || ctx.historyHide.some((h) => (c.cwd || "").startsWith(h))) continue;
        const t = findTranscript(ctx, c.id);
        if (t && pickTitle(c.id, await convMeta(t.path), titles, autoTitles)) continue; // listed from its transcript, on its own page
        const title = c.text.replace(HIDDEN_TAG, "").replace(/\s+/g, " ").trim().slice(0, 400);
        if (title) out.push({ sessionId: c.id, title, cwd: c.cwd, mtime: c.at, project: "" });
      }
      out.sort((a, b) => b.mtime - a.mtime);
    }
    // First page always carries the favorited conversations too — even if a starred chat has aged
    // out of the recent window it must never vanish from the Favorites section.
    let favorites: ConvRow[] = [];
    if (offset === 0) {
      const favIds = await loadFavs(ctx.favoritesFile);
      const present = new Set(out.map((o) => o.sessionId));
      for (const id of favIds) {
        if (present.has(id) || delegationIndex().children.has(id) || continuedChatIds(new Set(rows.map(row => row.sessionId))).has(id)) continue;
        const t = findTranscript(ctx, id);
        if (!t) continue;
        const meta = await convMeta(t.path);
        const title = pickTitle(id, meta, titles, autoTitles);
        if (!title) continue;
        let mtime = 0;
        try {
          const st = statSync(t.path);
          mtime = Date.now() - st.mtimeMs < RECENT_MS ? await lastActivityMs(t.path, st.size, st.mtimeMs) : st.mtimeMs;
        } catch {}
        favorites.push({ sessionId: id, title, cwd: meta.cwd, mtime, project: t.project });
      }
    }
    return jsonRes({ conversations: out, favorites, nextOffset: i, hasMore, delegatedIds: [...delegationIndex().children.keys(), ...continuedChatIds(new Set(rows.map(row => row.sessionId)))] }, ctx, req);
  }

  // Delete a conversation: remove its transcript (+ any subagents sidecar dir) and drop it from
  // favorites/titles. Guarded to the data dir and refuses agent/automation dirs.
  if (req.method === "POST" && path === "/app/api/delete") {
    if (ctx.noDelete) return jsonRes({ error: "Deleting chats is turned off on this account." }, ctx, req, 403);
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!/^[A-Za-z0-9-]{6,}$/.test(id)) return jsonRes({ error: "bad id" }, ctx, req, 400);
    const t = findTranscript(ctx, id);
    if (!t) return jsonRes({ error: "not found" }, ctx, req, 404);
    const pdir = join(ctx.dataDir, t.project);
    if (ctx.hideProjectDirs.some((d) => pdir === d || pdir.startsWith(d + "/"))) return jsonRes({ error: "forbidden" }, ctx, req, 403);
    try { get(id)?.close(); } catch {} // stop a live session first
    if (id.startsWith("codex-")) await deleteCodexConversation(id);
    else if (id.startsWith("handoff-")) deleteHandoff(id);
    else try { unlinkSync(t.path); } catch {}
    deleteLaunchContext(id);
    try { rmSync(join(pdir, id), { recursive: true, force: true }); } catch {} // subagents/<id> sidecar dir
    const favs = await loadFavs(ctx.favoritesFile); if (favs.delete(id)) await saveFavs(ctx.favoritesFile);
    const titles = await loadTitles(ctx.titlesFile); if (titles[id]) { delete titles[id]; await saveTitles(ctx.titlesFile); }
    return jsonRes({ ok: true }, ctx, req);
  }

  // Search in bounded pages so old chats remain searchable without one huge request.
  if (req.method === "GET" && path === "/app/api/search") {
    const url = new URL(req.url);
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (q.length < 2) return jsonRes({ results: [], q, hasMore: false }, ctx, req);
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
    const titles = await loadTitles(ctx.titlesFile);
    const autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
    const rows = await listConversations(ctx);
    const results: { sessionId: string; title: string; cwd: string | null; mtime: number; snippet: string; count: number }[] = [];
    const deadline = Date.now() + 750;
    let i = offset;
    for (; i < rows.length && i < offset + 50; i++) {
      if (req.signal.aborted || (i > offset && Date.now() >= deadline)) break;
      const r = rows[i];
      const meta = await convMeta(r.path);
      if (ctx.historyHide.some(h => (meta.cwd || "").startsWith(h))) continue;
      const title = pickTitle(r.sessionId, meta, titles, autoTitles) || "(untitled)";
      let count = 0, snippet = "";
      // Match decoded, reconstructed messages: raw JSON misses escaped characters and
      // words split across streaming deltas (especially Codex transcripts).
      for (const event of await replayAny(r.path)) {
        const msg = event.t === "user" || event.t === "text" ? event.text : "";
        const idx = msg.toLowerCase().indexOf(q);
        if (idx < 0) continue;
        count++;
        if (!snippet) {
          const start = Math.max(0, idx - 40), end = Math.min(msg.length, idx + q.length + 90);
          snippet = (start ? "…" : "") + msg.slice(start, end).replace(/\s+/g, " ").trim() + (end < msg.length ? "…" : "");
        }
      }
      if (count || title.toLowerCase().includes(q)) results.push({ sessionId: r.sessionId, title, cwd: meta.cwd, mtime: r.mtime, snippet: snippet || "Matched conversation title", count });
    }
    return jsonRes({ results, q, nextOffset: i, hasMore: i < rows.length }, ctx, req);
  }

  // Replay a past conversation into the normalized event list the UI renders.
  if (req.method === "GET" && path.startsWith("/app/api/conversation/")) {
    const requestedId = decodeURIComponent(path.slice("/app/api/conversation/".length));
    const live = get(requestedId);
    const id = live?.id || requestedId;
    const found = findTranscript(ctx, id);
    // A chat whose first message was just sent has no transcript until its process is up: it opens
    // (on any screen) with that message, and the stream carries the rest.
    if (!found && !live?.firstText) return jsonRes({ error: "not found" }, ctx, req, 404);
    const events = found ? await replayAny(found.path) : [{ t: "user", text: live!.firstText!.replace(HIDDEN_TAG, "") } as AppEvent];
    const meta: ConvMeta = found ? await convMeta(found.path) : { title: null, cwd: live!.cwd, first: live!.firstText };
    const chosen = (await loadModelChoices(modelChoicesFile))[id];
    if (chosen && !live) {
      // Swap the trailing concrete-model event for the user's choice (same index, so delta cursors hold).
      let i = events.length - 1;
      while (i >= 0 && events[i].t !== "model") i--;
      if (i >= 0) events[i] = { t: "model", model: chosen } as AppEvent; else events.push({ t: "model", model: chosen } as AppEvent);
    }
    // Delta fetch: `?since=N` returns only the events after the caller's cursor. The transcript is
    // append-only, so events[0..N] are stable and folding the tail onto the caller's already-reduced
    // items gives the same result as reducing the whole thing (it is a plain fold). Reopening a long
    // chat then costs a few KB instead of the whole transcript, which is what makes it survive a weak
    // link. Out-of-range or absent cursor falls back to a full send with delta:false, so a client that
    // has diverged (or a legacy cache with no cursor) always self-heals.
    // `?meta=1` answers with the cursor and nothing else. A conversation the app streamed live has an
    // untrustworthy cursor (live events are not transcript events), and re-establishing it by pulling
    // the whole transcript would cost hundreds of KB on exactly the link we are trying to protect.
    // This costs about 20 bytes instead.
    if (new URL(req.url).searchParams.get("meta") === "1") {
      return jsonRes({ sessionId: id, cwd: meta.cwd, title: meta.aiTitle || meta.title || meta.first, evTotal: events.length, live: !!live, busy: !!live?.busy, epoch: live?.epoch ?? null, seq: live?.seq ?? -1 }, ctx, req);
    }
    const sinceRaw = new URL(req.url).searchParams.get("since");
    const since = sinceRaw == null ? -1 : parseInt(sinceRaw, 10);
    const delta = !id.startsWith("codex-") && Number.isInteger(since) && since >= 0 && since <= events.length;
    // A full snapshot of a running turn also carries its half-written blocks (read after the
    // transcript, in the same tick as `seq`), so the client's items and stream cursor agree. A block
    // the transcript already holds word for word is skipped. Not added to a delta: those must stay
    // pure transcript events. `partial` tells the client its cursor is not a transcript cursor.
    let partial: AppEvent[] = [];
    // Codex persists each delta before broadcasting it. Only Claude keeps
    // uncommitted text and held messages outside its transcript.
    if (!delta && live instanceof Conversation && live.busy) {
      const done = new Set(events.filter((e) => e.t === "text" || e.t === "thinking").slice(-20).map((e) => (e as { text: string }).text));
      partial = [...live.openBlocks().filter((e) => !done.has((e as { text: string }).text)), ...live.heldEvents()];
    }
    return jsonRes({
      sessionId: id, cwd: meta.cwd, title: meta.aiTitle || meta.title || meta.first,
      events: delta ? events.slice(since) : partial.length ? [...events, ...partial] : events,
      delta, evTotal: events.length, partial: partial.length > 0 || !found, // no transcript: not a transcript cursor either
      live: !!live, busy: !!live?.busy, pendingAsks: live?.listPendingAsks() || [],
      epoch: live?.epoch ?? null, seq: live?.seq ?? -1, phase: live?.phase ?? "idle", model: live?.turnModel ?? live?.model ?? chosen ?? meta.model ?? lastModelEvent(events),
      modelChoice: live?.model ?? chosen ?? meta.model ?? null, plan: live?.plan ?? null,
      planChoice: usablePlan(live?.planChoice ?? planChoices[id] ?? readPlan()),
    }, ctx, req);
  }

  // Start a chat: brand-new (no resume) or resume an existing session id. Kicks the first turn.
  if (req.method === "POST" && path === "/app/api/start") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const rawText = String(b.text ?? "").trim();
    if (!rawText) return jsonRes({ error: "empty message" }, ctx, req, 400);
    if (b.agentDepth != null && (!Number.isInteger(b.agentDepth) || b.agentDepth < 0 || b.agentDepth > 3)) return jsonRes({ error: "Agent depth must be between 0 and 3." }, ctx, req, 400);
    const dup = dedupSeen(b.cid); // a redelivery of an already-processed turn -> ack, do not send again
    if (dup) { tlog("dedup", { route: "start", conv: dup.id, cid: shortCid(b.cid) }); return jsonRes({ id: dup.id, deduped: true }, ctx, req); }
    const text = b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText; // voice mode -> append the brief/TTS directive
    // Only the browser sends human:true. Every other caller (restart-wake, the redeploy script,
    // subscription-resume, ct-auto-update, any future script) is automated by default and renders
    // as a grey notice, so a new sender can never show as the user (user-rows.ts).
    const human = b.human === true;
    const resume: string | undefined = b.resume && /^[A-Za-z0-9-]{6,}$/.test(b.resume) ? b.resume : undefined;
    // One process per session id: a session a terminal tab (or any other process) runs is never
    // resumed in a second process here (session-lock.ts; 2026-11-21, session a336eb2d ran twice).
    if (resume) {
      const held = sessionHolders(resume);
      if (held.length) { tlog("reject", { route: "start", conv: resume, cid: shortCid(b.cid), why: "held", pid: held[0].pid, entrypoint: held[0].entrypoint }); return jsonRes({ error: heldMessage(held[0]), code: "held", pid: held[0].pid }, ctx, req, 409); }
    }
    const stored = resume ? findTranscript(ctx, resume) : null;
    const previous = stored ? await convMeta(stored.path) : null;
    const cwd = startCwd({ resume: !!resume, transcriptCwd: previous?.cwd || null, clientCwd: b.cwd, defaultCwd: ctx.defaultCwd });
    let model: string | undefined = typeof b.model === "string" && b.model ? b.model : previous?.model || ctx.defaultModel;
    if (resume && !stored && !get(resume)) return jsonRes({ error: "Conversation not found" }, ctx, req, 404);
    if ((codexOff(ctx) && (isCodexModel(model) || resume?.startsWith("codex-"))) || (ctx.guest && resume?.startsWith("handoff-"))) return jsonRes({ error: "Codex is available only to the owner account." }, ctx, req, 403);
    if (codexBlocked(ctx, model)) return jsonRes({ error: "This model is unavailable for this account." }, ctx, req, 403);
    if (resume && previous?.model && isCodexModel(model) !== isCodexModel(previous.model)) return jsonRes({ error: "Use the model selector to transfer this conversation to another provider." }, ctx, req, 409);
    if (ctx.guest && model && GUEST_BLOCKED.test(model)) return jsonRes({ error: "This account cannot use Fable. Pick another model." }, ctx, req, 400);
    // if already live under this session id, just send into it
    const existing = resume ? get(resume) : undefined;
    if (existing) { tlog("accept", { route: "start", conv: existing.id, cid: shortCid(b.cid), chars: text.length, mode: "resumed-live" }); enableFallback(existing, ctx); existing.setClientTz(b.tz); existing.send(text, typeof b.cid === "string" ? b.cid : undefined, human); dedupRecord(b.cid, existing.id); return jsonRes({ id: existing.id, resumed: true }, ctx, req); }
    // The chat's plan: the sender's pick, else the plan this chat was last set to, else the selection.
    const plan: string | undefined = typeof b.plan === "string" ? b.plan : resume ? planChoices[resume] : undefined;
    const conv = getOrCreate(resume || null, { cwd, model, plan, resume, spawnName: resume ? loadSpawned(ctx)[resume] : undefined, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile, settings: sessionSettingsFrom(b.settings, ctx) || previous?.settings, sharedTools: ctx.sharedTools, agentDepth: b.agentDepth || 0, parentSession: typeof b.parentSession === "string" ? (get(b.parentSession)?.id || b.parentSession) : undefined });
    tlog("accept", { route: "start", conv: conv.id, cid: shortCid(b.cid), chars: text.length, mode: resume ? "resume" : "new" });
    enableFallback(conv, ctx);
    conv.setClientTz(b.tz);
    void conv.run(text, typeof b.cid === "string" ? b.cid : undefined, human);
    dedupRecord(b.cid, conv.id);
    if (!resume) notifyListChanged(); // a new chat exists from this moment, on every screen
    return jsonRes({ id: conv.id, cwd, model: model || null, epoch: conv.epoch }, ctx, req);
  }

  // Fork a conversation: copy its transcript to a new session id, which is what the CLI's
  // --fork-session does. The copy resumes with the full context and the original is left untouched.
  // A busy source may end in a half-written line, so lines that do not parse are dropped.
  if (req.method === "POST" && path === "/app/api/fork") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const found = findTranscript(ctx, id);
    if (!found) return jsonRes({ error: "no transcript for id" }, ctx, req, 404);
    if (id.startsWith("codex-")) {
      const fork = await forkCodexConversation(id);
      const seed = readLaunchContext(id);
      if (seed) saveLaunchContext(fork.id, { ...seed.options, resume: fork.id, handoffFork: true }, seed.events);
      return jsonRes({ ok: true, ...fork }, ctx, req);
    }
    if (id.startsWith("handoff-")) {
      const h = readHandoff(id)!;
      const copy = createHandoff(h.source, h.model, h.cwd, h.title + " (fork)", h.events);
      return jsonRes({ ok: true, id: copy.id, title: copy.title }, ctx, req);
    }
    const newId = crypto.randomUUID();
    const out: string[] = [];
    for (const line of (await Bun.file(found.path).text()).split("\n")) {
      if (!line.trim()) continue;
      let o: any; try { o = JSON.parse(line); } catch { continue; }
      if (o && typeof o === "object" && "sessionId" in o) o.sessionId = newId;
      out.push(JSON.stringify(o));
    }
    if (!out.length) return jsonRes({ error: "transcript is empty" }, ctx, req, 409);
    await Bun.write(join(ctx.dataDir, found.project, newId + ".jsonl"), out.join("\n") + "\n");
    const seed = readLaunchContext(id);
    if (seed) saveLaunchContext(newId, { ...seed.options, resume: newId, handoffFork: true }, seed.events);
    const titles = await loadTitles(ctx.titlesFile);
    const base = pickTitle(id, await convMeta(found.path), titles, await loadAutoTitles(ctx.autoTitlesFile));
    titles[newId] = ((base || "Chat").replace(/ \(fork\)$/, "") + " (fork)").slice(0, 200);
    await saveTitles(ctx.titlesFile);
    tlog("fork", { conv: id, to: newId, lines: out.length });
    return jsonRes({ ok: true, id: newId, title: titles[newId] }, ctx, req);
  }

  // Follow-up turn into an already-open conversation.
  if (req.method === "POST" && path === "/app/api/send") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (!conv) return jsonRes({ error: "no live conversation for id (start or resume it first)" }, ctx, req, 409);
    const rawText = String(b.text ?? "").trim();
    if (!rawText) return jsonRes({ error: "empty message" }, ctx, req, 400);
    // A connected plan never draws on the shared ration. Shared: the weekly track, and the Fable track for a Fable model.
    const tracks = usablePlan(conv.planChoice) !== "shared" ? null : readRation()?.tracks;
    if (tracks?.weekly?.active && tracks.weekly.spent) return jsonRes({ error: rationLine(tracks.weekly) }, ctx, req, 429);
    if (/fable/i.test(conv.model ?? "") && tracks?.fable?.active && tracks.fable.spent) return jsonRes({ error: rationLine(tracks.fable, "Fable ration") }, ctx, req, 429);
    if (dedupSeen(b.cid)) { tlog("dedup", { route: "send", conv: conv.id, cid: shortCid(b.cid) }); return jsonRes({ ok: true, id: conv.id, deduped: true }, ctx, req); } // redelivery -> ack, don't re-send
    tlog("accept", { route: "send", conv: conv.id, cid: shortCid(b.cid), chars: rawText.length });
    enableFallback(conv, ctx);
    conv.setClientTz(b.tz);
    conv.send(b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText, typeof b.cid === "string" ? b.cid : undefined, b.human === true); // voice mode -> append the brief/TTS directive
    dedupRecord(b.cid, conv.id);
    return jsonRes({ ok: true, id: conv.id }, ctx, req);
  }

  // Edit an earlier user turn and re-run from there (full rollback): roll files back to that turn's
  // checkpoint, fork the transcript so the turn and everything after it are dropped, then run the
  // edited text. index = 0-based ordinal among user turns (matches the UI's user bubbles). The new
  // forked session id arrives on the stream (init), which rebinds the client automatically.
  if (req.method === "POST" && path === "/app/api/edit") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const uuid = String(b.uuid || "");
    const rawText = String(b.text ?? "").trim();
    if (!id || !uuid || !rawText) return jsonRes({ error: "id, uuid and text required" }, ctx, req, 400);
    if (dedupSeen(b.cid)) return jsonRes({ ok: true, id, deduped: true }, ctx, req);
    const found = findTranscript(ctx, id);
    if (!found) return jsonRes({ error: "no transcript for id" }, ctx, req, 404);
    if (id.startsWith("codex-") || id.startsWith("handoff-")) return jsonRes({ error: "Editing earlier turns with file rollback is available for Claude chats. Fork this chat to continue from a separate copy." }, ctx, req, 409);
    if ((readLaunchContext(id)?.events || []).some((e: any) => e.t === "user" && e.uuid === uuid)) return jsonRes({ error: "This turn belongs to the original chat. Edit it there." }, ctx, req, 409);
    const points = await resolveEditPoints(found.path, uuid);
    if (!points) { tlog("reject", { route: "edit", conv: id, uuid, why: "no such message" }); return jsonRes({ error: "message not found" }, ctx, req, 404); }
    const meta = await convMeta(found.path);
    let conv = get(id);
    if (!conv) { // booting it for the rewind would resume the id next to the process that runs it
      const held = sessionHolders(id);
      if (held.length) { tlog("reject", { route: "edit", conv: id, why: "held", pid: held[0].pid, entrypoint: held[0].entrypoint }); return jsonRes({ error: heldMessage(held[0]), code: "held", pid: held[0].pid }, ctx, req, 409); }
    }
    if (!conv) { conv = getOrCreate(id, { cwd: meta.cwd || ctx.defaultCwd, model: b.model || undefined, resume: id, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile, sharedTools: ctx.sharedTools }); await conv.bootForRewind(); }
    const text = b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText;
    tlog("accept", { route: "edit", conv: conv.id, cid: shortCid(b.cid), chars: text.length, uuid });
    enableFallback(conv, ctx);
    conv.setClientTz(b.tz);
    const rewind = await conv.editTurn(points.forkAtUuid, points.rewindToUuid, text, typeof b.cid === "string" ? b.cid : undefined);
    dedupRecord(b.cid, conv.id);
    return jsonRes({ ok: true, id: conv.id, rewind }, ctx, req);
  }

  // Delete a user turn and everything after it: the conversation goes back to how it was before
  // that message. Chat only, files on disk are left alone (Filip, 2026-10-26). A fork cannot do this:
  // the SDK writes a forked session only when its first new message is sent, so a fork with nothing
  // to send leaves no trace. Instead the live session is stopped and the transcript is cut right
  // after the last entry the kept history ends on. The cut tail is kept under DELETED_DIR.
  if (req.method === "POST" && path === "/app/api/delete-from") {
    if (ctx.noDelete) return jsonRes({ error: "Deleting chats is turned off on this account." }, ctx, req, 403);
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const uuid = String(b.uuid || "");
    if (!id || !uuid) return jsonRes({ error: "id and uuid required" }, ctx, req, 400);
    const found = findTranscript(ctx, id);
    if (!found) return jsonRes({ error: "no transcript for id" }, ctx, req, 404);
    if (id.startsWith("codex-") || id.startsWith("handoff-")) return jsonRes({ error: "Delete from here is available for Claude chats only." }, ctx, req, 409);
    if ((readLaunchContext(id)?.events || []).some((e: any) => e.t === "user" && e.uuid === uuid)) return jsonRes({ error: "This turn belongs to the original chat." }, ctx, req, 409);
    const points = await resolveEditPoints(found.path, uuid);
    if (!points) { tlog("reject", { route: "delete-from", conv: id, uuid, why: "no such message" }); return jsonRes({ error: "message not found" }, ctx, req, 404); }
    if (!points.forkAtUuid) return jsonRes({ error: "first message: delete the conversation instead" }, ctx, req, 400);
    discard(id);
    await new Promise((r) => setTimeout(r, 500)); // let the stopped CLI process exit before the file is cut
    const buf = readFileSync(found.path);
    let pos = 0, cut = -1;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl < 0 ? buf.length : nl + 1;
      try { if (JSON.parse(buf.subarray(pos, end).toString("utf8")).uuid === points.forkAtUuid) cut = end; } catch { /* partial line */ }
      pos = end;
    }
    if (cut < 0) return jsonRes({ error: "could not find the cut point (reload and retry)" }, ctx, req, 409);
    try { mkdirSync(DELETED_DIR, { recursive: true }); writeFileSync(join(DELETED_DIR, `${id}-${Date.now()}.jsonl.cut`), buf.subarray(cut)); } catch { /* the cut still goes ahead */ }
    truncateSync(found.path, cut);
    tlog("accept", { route: "delete-from", conv: id, uuid, cutBytes: buf.length - cut });
    return jsonRes({ ok: true, id }, ctx, req);
  }

  // Live event stream (SSE). Must already be started (GET can't carry the first turn).
  if (req.method === "GET" && path.startsWith("/app/stream/")) {
    const id = decodeURIComponent(path.slice("/app/stream/".length));
    const conv = get(id);
    if (!conv) return new Response("data: " + JSON.stringify({ t: "error", message: "conversation not open" }) + "\n\n", { status: 404, headers: { ...ctx.cors(req), "Content-Type": "text/event-stream" } });
    // tail=1: reconnecting to a live conversation already rebuilt from transcript + pending
    // asks -> stream only future events so the current turn isn't rendered twice.
    const tail = new URL(req.url).searchParams.get("tail") === "1";
    enableFallback(conv, ctx);
    return sseStream(conv, ctx, req, tail);
  }

  if (req.method === "POST" && path === "/app/api/model") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const conv = get(id);
    const found = findTranscript(ctx, id);
    const meta = found ? await convMeta(found.path) : null;
    if (!conv && !found) return jsonRes({ error: "conversation not found" }, ctx, req, 404);
    if (typeof b.model !== "string" || !b.model) return jsonRes({ error: "model required" }, ctx, req, 400);
    if (ctx.guest && (GUEST_BLOCKED.test(b.model) || (codexOff(ctx) && isCodexModel(b.model)) || codexBlocked(ctx, b.model))) return jsonRes({ error: "This model is unavailable for this account." }, ctx, req, 403);
    if (isCodexModel(conv?.model || meta?.model) !== isCodexModel(b.model)) {
      // Guests have no provider handoffs, so a switch between Claude and GPT needs a new chat.
      if (ctx.guest) return jsonRes({ error: "Start a new chat to switch between Claude and GPT models." }, ctx, req, 409);
      if (conv?.busy || conv?.listPendingAsks().length) return jsonRes({ error: "Stop or finish the current turn before changing providers." }, ctx, req, 409);
      if (!found) return jsonRes({ error: "Chat history is not available yet. Keep this chat open and retry the switch." }, ctx, req, 409);
      const events = await replayAny(found.path, true);
      if (!events.length) return jsonRes({ error: "No history available to transfer yet." }, ctx, req, 409);
      try {
        const h = createHandoff(id, b.model, conv?.cwd || meta?.cwd || ctx.defaultCwd, pickTitle(id, meta || { title: null }, await loadTitles(ctx.titlesFile), await loadAutoTitles(ctx.autoTitlesFile)) || "Continued chat", events);
        return jsonRes({ ok: true, id: h.id, model: h.model, forked: true }, ctx, req);
      } catch (e: any) { return jsonRes({ error: e.message }, ctx, req, 400); }
    }
    if (!conv) {
      if (id.startsWith("handoff-")) {
        const h = readHandoff(id)!;
        const updated = createHandoff(h.source, b.model, h.cwd, h.title, h.events);
        deleteHandoff(id);
        return jsonRes({ ok: true, id: updated.id, model: b.model, forked: true }, ctx, req);
      }
      const prior = readLaunchContext(id);
      saveLaunchContext(id, { ...(prior?.options || {}), cwd: meta?.cwd || ctx.defaultCwd, model: b.model }, prior?.events || []);
      return jsonRes({ ok: true, model: b.model }, ctx, req);
    }
    await conv.setModel(b.model);
    return jsonRes({ ok: true, model: b.model }, ctx, req);
  }

  // Effort level / advisor model / fast mode for one conversation. Whitelisted: this writes into
  // Claude Code's flag settings layer, so anything accepted here would override the user's own
  // settings.json for the session, and only these four are things the chat UI actually offers.
  if (req.method === "POST" && path === "/app/api/settings") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (!conv) return jsonRes({ error: "no live conversation" }, ctx, req, 409);
    const patch: SessionSettings = {};
    if ("effortLevel" in b) {
      const v = b.effortLevel;
      if (v === null) patch.effortLevel = null;
      else if (effortAllowed(ctx, String(v))) patch.effortLevel = String(v) as SessionSettings["effortLevel"];
      else return jsonRes({ error: `effortLevel must be null or one of ${EFFORT_LEVELS.filter((lv) => effortAllowed(ctx, lv)).join(", ")}` }, ctx, req, 400);
    }
    if (ctx.guest && b.advisorModel && GUEST_BLOCKED.test(String(b.advisorModel))) return jsonRes({ error: "This account cannot use Fable. Pick another advisor model." }, ctx, req, 400);
    if ("advisorModel" in b) patch.advisorModel = b.advisorModel === null ? null : String(b.advisorModel).slice(0, 64);
    if ("fastMode" in b) patch.fastMode = b.fastMode === null ? null : !!b.fastMode;
    if ("alwaysThinkingEnabled" in b) patch.alwaysThinkingEnabled = b.alwaysThinkingEnabled === null ? null : !!b.alwaysThinkingEnabled;
    if (!Object.keys(patch).length) return jsonRes({ error: "no recognised setting in body" }, ctx, req, 400);
    await conv.setSettings(patch);
    return jsonRes({ ok: true, settings: conv.settings }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/interrupt") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (conv) await conv.interrupt();
    return jsonRes({ ok: !!conv }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/close") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (conv) conv.close();
    return jsonRes({ ok: !!conv }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/email-compose") {
    try {
      const b = await req.json() as any;
      const conv = b.id ? get(String(b.id)) : undefined;
      if (!conv || !("composeEmail" in conv)) return jsonRes({ error: "Active Codex conversation required" }, ctx, req, 400);
      const { id, ...draft } = b;
      const result = await (conv as any).composeEmail(draft);
      return jsonRes({ result }, ctx, req);
    } catch (error) { return jsonRes({ error: String(error) }, ctx, req, 400); }
  }

  // The user tapped an option for an ask_user prompt -> unblock the tool + let Claude continue.
  if (req.method === "POST" && path === "/app/api/ask-answer") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    const askId = String(b.askId || "");
    const answer = String(b.answer ?? "");
    if (!conv || !askId) return jsonRes({ error: "id + askId required" }, ctx, req, 400);
    const ok = conv.answerAsk(askId, answer);
    return jsonRes({ ok }, ctx, req);
  }

  // File upload into a conversation's cwd (so Claude can read it next turn).
  if (req.method === "POST" && path === "/app/api/upload") {
    const ct = req.headers.get("content-type") || "";
    if (!ct.startsWith("multipart/form-data")) return jsonRes({ error: "expected multipart/form-data" }, ctx, req, 400);
    const form = await req.formData();
    const file = form.get("file");
    const id = String(form.get("id") || "");
    const conv = id ? get(id) : undefined;
    let cwd = conv?.cwd;
    if (!cwd && id) { const t = findTranscript(ctx, id); if (t) cwd = (await convMeta(t.path)).cwd || undefined; }
    cwd ||= ctx.defaultCwd;
    if (!(file instanceof File)) return jsonRes({ error: "no file" }, ctx, req, 400);
    const safe = file.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120) || "upload";
    const destDir = join(cwd, "uploads");
    // Never overwrite an earlier upload. iOS names every camera capture "image.jpg", so writing to the
    // bare name replaced the previous photo and every older chat that showed one rendered the newest.
    // The exclusive create ("wx") claims the name, so two uploads of the same name at once cannot both win.
    const claimName = async (): Promise<string> => {
      mkdirSync(destDir, { recursive: true });
      const dot = safe.lastIndexOf(".");
      const stem = dot > 0 ? safe.slice(0, dot) : safe, ext = dot > 0 ? safe.slice(dot) : "";
      for (let n = 1; ; n++) {
        const dest = join(destDir, n === 1 ? safe : `${stem}-${n}${ext}`);
        try { await (await fsp.open(dest, "wx")).close(); return dest; } catch (e: any) { if (e?.code !== "EEXIST") throw e; }
      }
    };
    // Chunked mode: Cloudflare caps each request body at 100 MB, so the client sends larger files in
    // pieces. Each piece is written at its offset into a .part file; the last one renames it into place.
    // Writing at the offset (rather than appending) makes a retried piece harmless.
    const uploadId = String(form.get("uploadId") || "");
    if (uploadId) {
      if (!/^[A-Za-z0-9-]{8,64}$/.test(uploadId)) return jsonRes({ error: "bad uploadId" }, ctx, req, 400);
      const offset = Number(form.get("offset"));
      const part = join(destDir, `.${safe}.${uploadId}.part`);
      const receipt = part + ".done";
      // A lost final response must not turn a successfully completed upload into a 409.
      try {
        const saved = JSON.parse(await Bun.file(receipt).text());
        if (form.get("done") === "1" && saved.size === offset + file.size && await Bun.file(saved.path).exists()) return jsonRes({ ok: true, path: saved.path }, ctx, req);
        return jsonRes({ error: "upload already completed" }, ctx, req, 409);
      } catch { /* no completion receipt yet */ }
      let have = 0; try { have = statSync(part).size; } catch {}
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > have) return jsonRes({ error: `bad offset ${offset}, have ${have}` }, ctx, req, 409);
      try {
        mkdirSync(destDir, { recursive: true });
        const fh = await fsp.open(part, offset === 0 ? "w" : "r+");
        try { await fh.write(new Uint8Array(await file.arrayBuffer()), 0, file.size, offset); } finally { await fh.close(); }
        if (form.get("done") === "1") { const dest = await claimName(); await fsp.rename(part, dest); await Bun.write(receipt, JSON.stringify({ path: dest, size: offset + file.size })); return jsonRes({ ok: true, path: dest }, ctx, req); }
      } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 500); }
      return jsonRes({ ok: true, received: offset + file.size }, ctx, req);
    }
    let dest: string;
    try { dest = await claimName(); await Bun.write(dest, file); } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 500); }
    return jsonRes({ ok: true, path: dest }, ctx, req);
  }

  // Download a file from within a conversation's cwd (guard traversal).
  // Resolve a note referenced by name to a real file. Obsidian's [[wikilink]] names a note, not a
  // path: the target usually sits in a different folder of the vault, so the viewer's first read —
  // the name next to the linking note — misses. Given that missed path, this searches the note's own
  // tree for the basename and hands back where it actually is. Bounded by the same roots the
  // download route allows, so it cannot read or enumerate anything a download could not.
  if (req.method === "GET" && path === "/app/api/mdresolve") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    const from = u.searchParams.get("from") || "";
    if (!/\.(md|markdown)$/i.test(from)) return jsonRes({ error: "not a markdown path" }, ctx, req, 400);
    const conv = id ? get(id) : undefined;
    let base = conv?.cwd || undefined;
    if (!base && /^[A-Za-z0-9-]{6,}$/.test(id)) { const t = findTranscript(ctx, id); if (t) base = (await convMeta(t.path)).cwd || undefined; }
    base = base || ctx.defaultCwd;
    const rel = /^~(\/|$)/.test(from) ? join(process.env.HOME || homedir(), from.slice(1)) : from;
    const target = resolve(rel.startsWith("/") ? rel : join(base, rel));
    const under = (root: string) => target === root || target.startsWith(root.replace(/\/+$/, "") + "/");
    const roots = [base, ...ctx.downloadRoots];
    const root = roots.find(under);
    if (!root) return jsonRes({ error: "path outside conversation" }, ctx, req, 403);
    const wanted = (target.split("/").pop() || "").toLowerCase();
    // Search the note's own vault rather than the whole root: walk up from the note until a
    // directory that marks a tree of its own (.obsidian or .git), falling back to the root.
    const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
    let top = target.replace(/\/[^/]*$/, "");
    for (let d = top; d.length >= root.length; d = d.replace(/\/[^/]*$/, "")) {
      if (isDir(join(d, ".obsidian")) || isDir(join(d, ".git"))) { top = d; break; }
      if (d === root || !d.includes("/")) { top = root; break; }
    }
    // Breadth-first so a shallow match wins, and capped so a link into a huge tree cannot spin.
    const queue = [top];
    let seen = 0;
    while (queue.length && seen < 2000) {
      const dir = queue.shift() as string;
      seen++;
      let entries: import("fs").Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        if (e.isDirectory()) queue.push(join(dir, e.name));
        else if (e.name.toLowerCase() === wanted) return jsonRes({ path: join(dir, e.name) }, ctx, req);
      }
    }
    return jsonRes({ error: "not found" }, ctx, req, 404);
  }

  // Team to-do board (board.ts). GET returns the whole board; POST applies one operation on one item,
  // so two people editing different items never overwrite each other. `who` is the name the person
  // typed in the window; one PIN login is shared by the whole team, so the server cannot know it.
  if (ctx.board && path === "/app/api/board" && (req.method === "GET" || req.method === "POST")) {
    if (req.method === "GET") return jsonRes(readBoard(), ctx, req);
    let b: any = {}; try { b = await req.json(); } catch {}
    const ops = ["add", "edit", "claim", "done", "delete", "clearDone"];
    if (!b || !ops.includes(b.op)) return jsonRes({ error: "unknown op" }, ctx, req, 400);
    try { return jsonRes(applyOp(b as Op, String(b.who || "")).board, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // Sketchpad (app/sketch.tsx). Drawings are PNGs in one fixed folder per team, so Claude in the
  // team's chats can open them by path. The client only ever names a file; the name is cleaned and
  // joined to the folder, so it cannot point anywhere else. Saving an existing name replaces it.
  if (ctx.sketchDir && path === "/app/api/sketches") {
    const dir = ctx.sketchDir;
    const clean = (n: string) => (n.replace(/\.png$/i, "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80) || "sketch") + ".png";
    if (req.method === "GET") {
      let files: { name: string; path: string; mtime: number; size: number }[] = [];
      try {
        for (const n of readdirSync(dir)) {
          if (!/\.png$/i.test(n)) continue;
          try { const st = statSync(join(dir, n)); if (st.isFile()) files.push({ name: n, path: join(dir, n), mtime: st.mtimeMs, size: st.size }); } catch { /* */ }
        }
      } catch { /* folder not made yet */ }
      files.sort((a, b) => b.mtime - a.mtime);
      return jsonRes({ dir, files }, ctx, req);
    }
    if (req.method === "POST") {
      let b: any = {}; try { b = await req.json(); } catch {}
      const name = clean(String(b.name || ""));
      const dest = join(dir, name);
      if (b.op === "delete") {
        try { unlinkSync(dest); } catch (e: any) { return jsonRes({ error: e?.code === "ENOENT" ? "not found" : String(e?.message || e) }, ctx, req, 404); }
        return jsonRes({ ok: true }, ctx, req);
      }
      const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ""));
      if (!m) return jsonRes({ error: "expected a PNG data URL" }, ctx, req, 400);
      const bytes = Buffer.from(m[1], "base64");
      if (bytes.length > 8_000_000) return jsonRes({ error: "drawing too large" }, ctx, req, 413);
      try { mkdirSync(dir, { recursive: true }); await Bun.write(dest, bytes); } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 500); }
      return jsonRes({ ok: true, name, path: dest }, ctx, req);
    }
  }

  // Parts Inventory (app/inventory.tsx). Read-only: the client gets the whole file and searches it
  // locally. The file lives in the shared FTC folder, so Claude in every team's chats reads the same data.
  if (ctx.inventoryFile && req.method === "GET" && path === "/app/api/inventory") {
    try { return jsonRes(JSON.parse(await Bun.file(ctx.inventoryFile).text()), ctx, req); }
    catch (e: any) { return jsonRes({ error: e?.code === "ENOENT" ? "no inventory yet" : String(e?.message || e) }, ctx, req, 404); }
  }

  // Save a text file edited in the viewer's Edit tab. Same roots as the download route, limited to
  // existing .md/.markdown/.txt files so the editor cannot create files or rewrite code or config.
  // The client sends the ETag it read the file with; a mismatch means another writer (a Claude
  // session, the vault pull timer) changed the file since, and the save is refused unless forced.
  if (req.method === "POST" && path === "/app/api/save") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const rel = String(b.path || "");
    const content = typeof b.content === "string" ? b.content : null;
    if (content == null) return jsonRes({ error: "no content" }, ctx, req, 400);
    if (content.length > 2_000_000) return jsonRes({ error: "file too large" }, ctx, req, 413);
    if (!/\.(md|markdown|txt)$/i.test(rel)) return jsonRes({ error: "only .md and .txt files can be edited" }, ctx, req, 400);
    const conv = id ? get(id) : undefined;
    let base = conv?.cwd || undefined;
    if (!base && /^[A-Za-z0-9-]{6,}$/.test(id)) { const t = findTranscript(ctx, id); if (t) base = (await convMeta(t.path)).cwd || undefined; }
    base = base || ctx.defaultCwd;
    // Coding agents commonly link /path/file.ts:42; the suffix is a line reference.
    const fileRel = rel.replace(/:(\d+)(?::\d+)?$/, "");
    const relPath = /^~(\/|$)/.test(fileRel) ? join(process.env.HOME || homedir(), fileRel.slice(1)) : fileRel;
    const target = resolve(relPath.startsWith("/") ? relPath : join(base, relPath));
    const under = (root: string) => target === root || target.startsWith(root.replace(/\/+$/, "") + "/");
    if (!under(base) && !ctx.downloadRoots.some(under)) return jsonRes({ error: "path outside conversation" }, ctx, req, 403);
    const tagOf = () => { const st = statSync(target); return `"${Math.round(st.mtimeMs).toString(36)}-${st.size.toString(36)}"`; };
    let current: string;
    try { if (!statSync(target).isFile()) throw new Error(); current = tagOf(); } catch { return jsonRes({ error: "not found" }, ctx, req, 404); }
    if (b.etag && !b.force && b.etag !== current) return jsonRes({ error: "changed on disk since it was opened", conflict: true }, ctx, req, 409);
    try { await Bun.write(target, content); } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 500); }
    return jsonRes({ ok: true, path: target, etag: tagOf() }, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/download") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    const rel = u.searchParams.get("path") || "";
    const conv = id ? get(id) : undefined;
    let base = conv?.cwd || undefined;
    // Not live in memory (a historical conversation)? Recover its cwd from the transcript so
    // image previews in the chat log still resolve.
    if (!base && /^[A-Za-z0-9-]{6,}$/.test(id)) { const t = findTranscript(ctx, id); if (t) base = (await convMeta(t.path)).cwd || undefined; }
    base = base || ctx.defaultCwd;
    // "~/vault/note.md" is how Claude routinely writes a path; expand it before resolving, or it
    // lands under the chat's cwd and 404s. The traversal guard below still applies.
    // Coding agents commonly link /path/file.ts:42; the suffix is a line reference.
    const fileRel = rel.replace(/:(\d+)(?::\d+)?$/, "");
    const relPath = /^~(\/|$)/.test(fileRel) ? join(process.env.HOME || homedir(), fileRel.slice(1)) : fileRel;
    let target = resolve(relPath.startsWith("/") ? relPath : join(base, relPath)); // resolve() so a ".." in the path cannot walk out of a root
    // Traversal guard. The chat's own cwd always counts; the configured roots cover the rest of the
    // owner's filesystem, so a file Claude wrote outside the directory the chat happens to sit in
    // still resolves. A guest container ships no roots, so it keeps the old cwd-only behaviour.
    const under = (root: string) => target === root || target.startsWith(root.replace(/\/+$/, "") + "/");
    if (!under(base) && !ctx.downloadRoots.some(under)) return jsonRes({ error: "path outside conversation" }, ctx, req, 403);
    let f = Bun.file(target);
    // A miss on a relative link is usually Claude writing it relative to the folder its shell had
    // cd'd into rather than the chat's cwd (28 of 36 broken links in a week of transcripts). Every
    // transcript line records the shell's cwd, so retry against those, newest first. A path Claude
    // percent-encoded in the markdown arrives still encoded, so a decoded retry covers that too.
    // Each candidate passes the same root check, so the retry cannot reach anything a direct link could not.
    if (!(await f.exists())) {
      const tries: string[] = [];
      try { const dec = decodeURIComponent(relPath); if (dec !== relPath) tries.push(resolve(dec.startsWith("/") ? dec : join(base, dec))); } catch { /* malformed escape */ }
      // A link can carry a URL fragment ("slides.pdf#page=20"); the file is the part before it.
      const noFrag = relPath.replace(/(\.[A-Za-z0-9]+)#[^/]*$/, "$1");
      if (noFrag !== relPath) tries.push(resolve(noFrag.startsWith("/") ? noFrag : join(base, noFrag)));
      const t = findTranscript(ctx, conv?.id || id);
      const dirs = new Set<string>();
      if (t) {
        for (const line of (await Bun.file(t.path).text()).split("\n").reverse()) { const m = /"cwd":"(?:file:\/\/)?([^"]+)"/.exec(line); if (m) dirs.add(m[1]); }
        if (!relPath.startsWith("/")) for (const d of dirs) { tries.push(resolve(join(d, relPath))); if (noFrag !== relPath) tries.push(resolve(join(d, noFrag))); }
      }
      let hit = "";
      for (const c of tries) {
        const ok = (root: string) => c === root || c.startsWith(root.replace(/\/+$/, "") + "/");
        if ((ok(base) || ctx.downloadRoots.some(ok)) && (await Bun.file(c).exists())) { hit = c; break; }
      }
      // Still nothing: the file exists but not where the link says (written from a folder the
      // transcript never recorded, or moved since). Search the folders the chat worked in, then its
      // cwd, for the linked path as a suffix and then for the bare name. Only a single match in a
      // folder counts, so an ambiguous name such as preview.png is never answered with a guess.
      if (!hit) {
        const okRoot = (c: string) => [base as string, ...ctx.downloadRoots].some((root) => c === root || c.startsWith(root.replace(/\/+$/, "") + "/"));
        const clean = noFrag.replace(/^~?\/+/, "").split("/").filter((x) => x && x !== "." && x !== "..").join("/");
        const wants = [...new Set([clean, clean.split("/").pop() || ""])].filter(Boolean);
        const index = new Map<string, string[]>(); // scope -> every file path under it (capped)
        const walk = (top: string): string[] => {
          const out: string[] = []; const queue = [top]; let seen = 0;
          while (queue.length && seen < 3000) {
            const dir = queue.shift() as string; seen++;
            let entries: import("fs").Dirent[];
            try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
            for (const e of entries) {
              if (e.name.startsWith(".") || e.name === "node_modules") continue;
              if (e.isDirectory()) queue.push(join(dir, e.name)); else out.push(join(dir, e.name));
            }
          }
          return out;
        };
        search: for (const want of wants) {
          for (const scope of [...dirs, base as string]) {
            if (!okRoot(scope)) continue;
            if (!index.has(scope)) index.set(scope, walk(scope));
            const found = (index.get(scope) as string[]).filter((p) => p.endsWith("/" + want));
            if (found.length === 1) { hit = found[0]; break search; }
          }
        }
      }
      if (!hit) return jsonRes({ error: "not found" }, ctx, req, 404);
      target = hit; f = Bun.file(target);
    }
    const name = target.split("/").pop() || "download";
    // Freshness: the path is stable, so when Claude overwrites a file at the same name (an edited
    // chart/SVG) the browser would serve the cached copy and the change would never show. An ETag
    // off mtime+size plus no-cache makes the browser revalidate every time: 304 when the bytes are
    // unchanged (cheap), a fresh body the moment they change.
    let etag = "";
    try { const st = statSync(target); etag = `"${Math.round(st.mtimeMs).toString(36)}-${st.size.toString(36)}"`; } catch { /* */ }
    if (etag && req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { ...ctx.cors(req), ETag: etag, "Cache-Control": "no-cache" } });
    }
    // Images are usually rendered inline in the chat rather than saved, and "attachment" makes
    // opening one in a new tab download it instead of showing it. Everything else stays an
    // attachment so a click on a file card is still a download.
    // A file card's preview opens the file in a new tab, so PDFs and plain text render inline too.
    // HTML never does: served inline it would run script on this origin with the owner's session.
    const t = f.type || "";
    const inline = /^image\//.test(t) || t === "application/pdf" || t === "application/json" || (/^text\//.test(t) && !/html/.test(t));
    const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(f, { headers: { ...ctx.cors(req), "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`, "Cache-Control": "no-cache", ...(etag ? { ETag: etag } : {}) } });
  }

  return new Response("Not Found", { status: 404, headers: ctx.cors(req) });
}
