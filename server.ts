import { codexWindowShares } from "./codex-usage-shares";
// claude-terminal server (Bun). Two roles, path-routed by nginx:
//   - Terminal sidecar (owner-gated): /overlay.js, /upload, /sessions*, /theme, /usage (figure)
//     mounted by nginx at claude.<domain>/_ct/*  (strip prefix)
//   - Usage dashboard (public): /usage/ (page), /usage/api (JSON from SQLite), /usage/stream (SSE)
//     mounted by nginx at users.<domain>/usage/*
// Config-driven via config.json. Reads usage.db (written by collector.ts); never scrapes
// transcripts itself. HOME-relative for the per-instance terminal bits (tab-registry, settings,
// tmux), so the same binary runs for the host owner and inside each guest container.
import { isWorkUser, WORK_SUFFIX } from "./transcripts.ts";
import { hostMirror, mirrorPlanName, planAt, setHostUser, type Mirror } from "./plan.ts";
import { mkdir, rename, chmod } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { watch, readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import webpush from "web-push";
import { buildCostReport } from "./cost.ts";
import { Connections } from "./connections.ts";
import { readRation } from "./ration.ts";
import { appRoutes, startSpawned, type AppCtx } from "./app-server.ts";
import { initSubscriptionResume } from "./subscription-resume.ts";
import { installRestartWake } from "./restart-wake.ts";
import { startStatusPush, type StatusPayload } from "./status-push.ts";
import { liveActivity, setBuiltinMcp, builtinMcpNames, get as getLiveConv } from "./app-runner.ts";
import { reserveMcpNames } from "./app-mcp.ts";
import { initBstats, recordSample, countEvent, buildReport } from "./battery-stats.ts";

const CONFIG_PATH = process.argv[2] || join(import.meta.dir, "config.json");
const cfg = JSON.parse(await Bun.file(CONFIG_PATH).text());
const OWNER: string = cfg.owner;
setHostUser(OWNER); // the host owner's plan mirror lives under HOST_PLAN_DIR/<owner>
const DB_PATH: string = cfg.db;
const PORT = Number(process.env.PORT || cfg.port || 7682);
// 127.0.0.1 on the host (nginx is local); guests set "0.0.0.0" so docker port
// publishing can reach the in-container sidecar.
const HOST = cfg.host || "127.0.0.1";

// Terminal-only mode (no usage tracking) = per-guest sidecars: they serve the tab bar
// + paste for one isolated container and don't open a usage DB or serve the dashboard.
const USAGE_PAGE = cfg.usagePage !== false;

// The /usage/export secret. deploy/config.json.proposed is tracked in a PUBLIC repo and
// has to stay byte-identical to the live config, so an inline `exportToken` would leak.
// `exportTokenFile` points at a root:ctuser file instead; inline still works for guests.
const EXPORT_TOKEN: string = (() => {
  if (cfg.exportTokenFile) {
    try { return readFileSync(cfg.exportTokenFile, "utf8").trim(); }
    catch (e) { console.error(`exportTokenFile ${cfg.exportTokenFile} unreadable:`, e); return ""; }
  }
  return cfg.exportToken || "";
})();
const GATE = cfg.gateTerminal !== false; // guests are per-container isolated -> can disable
const HOME = process.env.HOME || `/home/${OWNER}`;
const REG_DIR = join(HOME, ".claude", "tab-registry");
const COUNTER_FILE = join(REG_DIR, ".counter");
const SETTINGS = join(HOME, ".claude", "settings.json");
const UPLOAD_DIR: string = cfg.uploadDir || "/tmp/claude-paste"; // one per Unix user when several share a box
const MAX_BYTES = 20 * 1024 * 1024;
const PUBLIC_DIR = join(import.meta.dir, "public");
const overlayPath = join(import.meta.dir, "overlay.js");
const bstatsClientPath = join(import.meta.dir, "bstats-client.js");

// #region PWA + Web Push config
const APP_NAME: string = cfg.appName || "Claude Terminal";
const APP_SHORT: string = cfg.appShort || "Claude";
const THEME_COLOR: string = cfg.themeColor || "#D97757";
const BG_COLOR: string = cfg.bgColor || "#1a1613";
const VAPID_SUBJECT: string = cfg.vapidSubject || "mailto:admin@localhost";
// runtime state (VAPID keypair + push subscriptions) lives OUTSIDE the repo,
// HOME-relative so the same binary works on the host and inside a guest container.
const STATE_DIR: string = cfg.stateDir || join(HOME, ".claude");
const VAPID_FILE = join(STATE_DIR, "claude-terminal-vapid.json");
const SUBS_FILE = join(STATE_DIR, "claude-terminal-push.json");
try { initBstats(join(STATE_DIR, "claude-terminal-bstats.db")); } catch (e) { console.error("bstats init failed", e); }
const PWA_DIR = join(import.meta.dir, "pwa");
const swPath = join(import.meta.dir, "sw.js");
const PWA_MIME: Record<string, string> = { ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
// #endregion

const MIME_EXT: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
  "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
};

await mkdir(UPLOAD_DIR, { recursive: true });
await mkdir(REG_DIR, { recursive: true });

// read-only handle on the collector-written DB (WAL, so it sees committed writes)
const db: Database | null = USAGE_PAGE ? new Database(DB_PATH, { readonly: true }) : null;
if (db) db.exec("PRAGMA busy_timeout = 5000;");

// #region usage leaderboard (SQLite -> the leaderboard.json shape the page already consumes)
const ROLLING_HOURS = 5, GAUGE_MAX = 5_000_000, HOURLY_HOURS = 168, SPARK_HOURS = 48;
const ACTIVE_MS = 15 * 60 * 1000;
// Subscription pot in USD, effective-dated by month so a mid-life price change only affects months
// from its breakpoint onward (older months keep their old split). cfg.subscriptionUsd is either a
// flat number, or an object of { "YYYY-MM": usd } breakpoints plus an optional "default" for months
// before the first breakpoint, e.g. { "default": 100, "2026-09": 200 }.
const SUB_SCHEDULE: { from: string; usd: number }[] = (() => {
  const v = cfg.subscriptionUsd;
  if (v == null) return [{ from: "0000-00", usd: 0 }];
  if (typeof v === "number") return [{ from: "0000-00", usd: v }];
  const pts = Object.entries(v).filter(([k]) => /^\d{4}-\d{2}$/.test(k)).map(([k, u]) => ({ from: k, usd: Number(u) }));
  pts.push({ from: "0000-00", usd: Number((v as any).default ?? 0) });
  return pts.sort((a, b) => (a.from < b.from ? -1 : 1));
})();
function subUsdFor(mk: string): number {
  let val = SUB_SCHEDULE[0]?.usd ?? 0;
  for (const p of SUB_SCHEDULE) { if (mk >= p.from) val = p.usd; else break; }
  return val;
}
// The flat figure the status payload reports. Read off the schedule rather than the raw config so
// an object-valued subscriptionUsd doesn't come through as NaN.
const SUBSCRIPTION_USD = SUB_SCHEDULE[SUB_SCHEDULE.length - 1]?.usd ?? 0;

const pad = (n: number) => String(n).padStart(2, "0");
const hourKeyOf = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}`;
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const monthLabel = (mk: string) => {
  const [y, m] = mk.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
};

function rolling(hours: Map<string, any>, metric: string, now: Date, n = ROLLING_HOURS): number {
  let t = 0;
  for (let i = 0; i < n; i++) {
    const b = hours.get(hourKeyOf(new Date(now.getTime() - i * 3600e3)));
    if (b) t += b[metric] || 0;
  }
  return t;
}
// The four categories every token total is made of, in the order the dashboard lists
// them. `total` is their sum, which is what the charts plot: output alone hid the cache
// traffic that dominates real usage.
const PART_KEYS = ["input", "output", "cache_creation", "cache_read"] as const;
const zeroParts = () => ({ input: 0, output: 0, cache_creation: 0, cache_read: 0, total: 0 });
function addParts(acc: Record<string, number>, r: any): void {
  for (const k of PART_KEYS) acc[k] += r[k] || 0;
  acc.total += r.total || 0;
}
const partsOf = (r: any) => ({
  input: r.input || 0, output: r.output || 0,
  cache_creation: r.cache_creation || 0, cache_read: r.cache_read || 0,
});

function sparkSeries(hours: Map<string, any>, now: Date, n: number, metric = "total"): number[] {
  const vals: number[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const b = hours.get(hourKeyOf(new Date(now.getTime() - i * 3600e3)));
    vals.push(b ? b[metric] || 0 : 0);
  }
  return vals;
}
// One series per category over the same hour axis, so a tooltip can break a point down
// into the numbers that add up to it.
function partsSeries(hours: Map<string, any>, now: Date, n: number): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const k of PART_KEYS) out[k] = sparkSeries(hours, now, n, k);
  return out;
}
// One series per connected plan with output in the window, in the order first used. Each hour's
// numbers are that plan's own output (hourly_plan, judged per record), never an hour-start lookup.
function sparkPlans(rows: { plan: string; hour_utc: string; output: number }[], now: Date, n: number, mirror: Mirror): { id: string; name: string; data: number[] }[] {
  const out = new Map<string, number[]>();
  const idx = new Map<string, number>();
  for (let i = 0; i < n; i++) idx.set(hourKeyOf(new Date(now.getTime() - (n - 1 - i) * 3600e3)), i);
  for (const r of [...rows].sort((a, b) => (a.hour_utc < b.hour_utc ? -1 : a.hour_utc > b.hour_utc ? 1 : 0))) {
    const i = idx.get(r.hour_utc);
    if (i == null || !r.output || r.plan === "shared" || r.plan === "box") continue;
    let data = out.get(r.plan);
    if (!data) out.set(r.plan, (data = new Array(n).fill(0)));
    data[i] += r.output;
  }
  return [...out].map(([id, data]) => ({ id, name: mirrorPlanName(mirror, id), data }));
}
function splitCents(amounts: Record<string, number>, pot: number): Record<string, number> {
  const total = Object.values(amounts).reduce((a, b) => a + b, 0);
  const cents: Record<string, number> = {};
  if (total <= 0) { for (const k in amounts) cents[k] = 0; return cents; }
  const exact: Record<string, number> = {};
  for (const k in amounts) { exact[k] = (pot * amounts[k]) / total; cents[k] = Math.floor(exact[k]); }
  let leftover = pot - Object.values(cents).reduce((a, b) => a + b, 0);
  const order = Object.keys(exact).sort((a, b) => exact[b] - cents[b] - (exact[a] - cents[a]));
  for (let i = 0; i < leftover; i++) cents[order[i]]++;
  return cents;
}

const qUsers = db?.query("SELECT user FROM cumulative ORDER BY user") as any;
const qHours = db?.query("SELECT * FROM hourly WHERE user = ?") as any;   // * : the per-category columns too
const qPlanHours = db?.query("SELECT plan, hour_utc, output FROM hourly_plan WHERE user = ? AND hour_utc >= ?") as any;
const qCum = db?.query("SELECT * FROM cumulative WHERE user = ?") as any;
const qMeta = db?.query("SELECT * FROM meta WHERE user = ?") as any;

// #region model weighting — "what did this usage actually cost"
// Every rate below is Anthropic's published list price, read off
// https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-09-22), not inferred:
//
//   model              input   5m write   1h write   cache read   output    ($/MTok)
//   Fable 5.2 / Mythos 5.2    8    10         16         0.20        40     <- from the CLI 2.1.321 model catalog, 2026-11-09
//   Fable 5.1 / Mythos 5.1   10    12.50      20         0.25        50     <- 0.025x read, not 0.1x
//   Fable 5   / Mythos 5     10    12.50      20         1.00        50
//   Opus 5.5                  4     5.00       8         0.20        20     <- 0.05x read, not 0.1x
//   Opus 5 / 4.8 / 4.7 / 4.6  5     6.25      10         0.50        25
//   Sonnet 5.5                2     2.50       4         0.20        10
//   Sonnet 5                  2     2.50       4         0.20        10     <- $2/$10 is now the standard price
//   Sonnet 4.6                3     3.75       6         0.30        15
//   Haiku 4.5                 1     1.25       2         0.10         5
//
// Two things the first cut of this got wrong, both of which mattered here:
//   1. It multiplied EVERY category by the OUTPUT price. A cache read is not priced like an output
//      token, and this box's raw total is ~99% cache reads, so the number was inflated ~14x.
//   2. It charged all cache writes at 1.25x input. A 1-HOUR write costs 2x, and this box writes
//      more 1h than 5m (26.0M vs 20.3M on Opus 5 alone), so model_usage now records the split.
//
// Normalised so one Sonnet 5 OUTPUT token = 1 weighted token: a "weighted token" is one Sonnet-5-
// output-token's worth of spend. Ratios land where you would expect — a Fable output token is 5.
interface Price { input: number; output: number; write5m: number; write1h: number; read: number }
const MODEL_PRICES: Record<string, Price> = {
  // Standard list prices, https://developers.openai.com/api/docs/pricing (2026-11-04).
  // Codex writes use the standard short-lived write rate when no duration is recorded.
  "gpt-6-astra":   { input: 10, output: 50, write5m: 12.5, write1h: 25, read: 1 },
  "gpt-6.1-sol":   { input: 2, output: 10, write5m: 2.5, write1h: 5, read: 0.1 },
  "gpt-6.1-terra": { input: 1, output: 5, write5m: 1.25, write1h: 2.5, read: 0.05 },
  "gpt-6-sol":     { input: 2, output: 10, write5m: 2.5, write1h: 5, read: 0.2 },
  "gpt-6-luna":    { input: 0.1, output: 0.5, write5m: 0.125, write1h: 0.25, read: 0.01 },
  "claude-fable-5-2":  { input: 8, output: 40, write5m: 10, write1h: 16, read: 0.2 },
  "claude-fable-5-1":  { input: 10, output: 50, write5m: 12.5, write1h: 20, read: 0.25 },
  "claude-mythos-5-1": { input: 10, output: 50, write5m: 12.5, write1h: 20, read: 0.25 },
  "claude-fable-5":    { input: 10, output: 50, write5m: 12.5, write1h: 20, read: 1 },
  "claude-mythos-5":   { input: 10, output: 50, write5m: 12.5, write1h: 20, read: 1 },
  "claude-opus-5-5":   { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
  "claude-opus-5":     { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  "claude-opus-4-8":   { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  "claude-opus-4-7":   { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  "claude-opus-4-6":   { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  "claude-opus-4-5":   { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.2 },
  "claude-sonnet-5":   { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.2 },
  "claude-sonnet-4-6": { input: 3, output: 15, write5m: 3.75, write1h: 6, read: 0.3 },
  "claude-sonnet-4-5": { input: 3, output: 15, write5m: 3.75, write1h: 6, read: 0.3 },
  "claude-haiku-4-5":  { input: 1, output: 5, write5m: 1.25, write1h: 2, read: 0.1 },
};
const BASELINE = MODEL_PRICES["claude-sonnet-5"].output; // $10/MTok = 1 weighted token
const FALLBACK_PRICE = MODEL_PRICES["claude-sonnet-5"];

// The model id in a transcript can carry a suffix ("claude-opus-5[1m]") or a date.
function priceFor(model: string): Price {
  if (!model) return FALLBACK_PRICE;
  const bare = String(model).replace(/\[1m\]$/, "");
  return MODEL_PRICES[bare] || MODEL_PRICES[bare.replace(/-\d{8}$/, "")] || FALLBACK_PRICE;
}

let qWeighted: any = null;
let qWeightedChecked = false;
function weightedTotals(): Record<string, { output: number; month_output: number; effective_total: number; month_effective_total: number }> {
  const out: Record<string, any> = {};
  if (!db) return out;
  if (!qWeightedChecked) {
    qWeightedChecked = true;
    try {
      const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get();
      if (t) qWeighted = db.query(`SELECT user, model, substr(minute_utc,1,7) AS ym,
        SUM(input) AS input, SUM(output) AS output, SUM(cache_creation) AS cw,
        SUM(cache_creation_5m) AS cw5m, SUM(cache_creation_1h) AS cw1h, SUM(cache_read) AS cr
        FROM model_usage GROUP BY user, model, ym`);
    } catch { qWeighted = null; }
  }
  if (!qWeighted) return out;
  const ym = new Date().toISOString().slice(0, 7);
  try {
    for (const r of qWeighted.all() as any[]) {
      const p = priceFor(r.model);
      const b = (out[r.user] ||= { output: 0, month_output: 0, effective_total: 0, month_effective_total: 0 });
      const wOut = ((r.output || 0) * p.output) / BASELINE;
      // Records predating the 5m/1h split leave both at 0; charge that remainder at the 5m rate.
      const w5 = r.cw5m || 0;
      const w1 = r.cw1h || 0;
      const wRest = Math.max(0, (r.cw || 0) - w5 - w1);
      const wAll = wOut
        + ((r.input || 0) * p.input) / BASELINE
        + ((w5 + wRest) * p.write5m) / BASELINE
        + (w1 * p.write1h) / BASELINE
        + ((r.cr || 0) * p.read) / BASELINE;
      b.output += wOut;
      b.effective_total += wAll;
      if (r.ym === ym) { b.month_output += wOut; b.month_effective_total += wAll; }
    }
    for (const u of Object.keys(out)) for (const k of Object.keys(out[u])) out[u][k] = Math.round(out[u][k]);
  } catch { /* weighting is a nicety; never break the board over it */ }
  return out;
}
// #endregion

// External-peer queries are prepared lazily: the external_* tables only exist once a
// collector that carries the newer schema has run. A vanilla DB (or a fresh deploy
// before the first collector tick) simply has no external users. Memoised once the
// tables appear so we don't re-check sqlite_master on every build.
let extQ: { users: any; cum: any; hours: any; meta: any } | null = null;
function ensureExt() {
  if (extQ || !db) return extQ;
  try {
    const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='external_cum'").get();
    if (!t) return null;
    extQ = {
      users: db.query("SELECT DISTINCT peer, user FROM external_cum ORDER BY peer, user"),
      cum: db.query("SELECT * FROM external_cum WHERE peer = ? AND user = ?"),
      hours: db.query("SELECT * FROM external_hourly WHERE peer = ? AND user = ?"),
      meta: db.query("SELECT * FROM external_meta WHERE peer = ? AND user = ?"),
    };
  } catch { extQ = null; }
  return extQ;
}
const extKey = (peer: string, user: string) => "ext_" + `${peer}_${user}`.replace(/[^A-Za-z0-9_]/g, "_");

// Per-model output grouped by user and month (UTC), for the weighted-output metric. Prepared
// lazily: model_usage only exists once a collector carrying that schema has run.
let qModelMonth: any = null, qModelMonthChecked = false;
function modelMonthQuery() {
  if (qModelMonthChecked || !db) return qModelMonth;
  qModelMonthChecked = true;
  try {
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get())
      qModelMonth = db.query(`SELECT user, substr(minute_utc,1,7) AS mk, model, sum(output) AS output, sum(input) AS input, sum(cache_read) AS cache_read,
        sum(cache_creation) AS cache_creation, sum(cache_creation_5m) AS cache_creation_5m,
        sum(cache_creation_1h) AS cache_creation_1h, sum(total) AS total
        FROM model_usage GROUP BY user, mk, model`);
  } catch { qModelMonth = null; }
  return qModelMonth;
}
// The same figure for external peers, when their export carried per-model detail. Keyed by peer
// and user so callers can map it onto extKey() the board already uses for those rows.
let qExtModelMonth: any = null, qExtModelMonthChecked = false;
function externalModelMonthQuery() {
  if (qExtModelMonthChecked || !db) return qExtModelMonth;
  qExtModelMonthChecked = true;
  try {
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='external_model_usage'").get())
      qExtModelMonth = db.query(`SELECT peer, user, mk, model, sum(output) AS output, sum(input) AS input, sum(cache_read) AS cache_read,
        sum(cache_creation) AS cache_creation, sum(cache_creation_5m) AS cache_creation_5m,
        sum(cache_creation_1h) AS cache_creation_1h, sum(total) AS total
        FROM external_model_usage GROUP BY peer, user, mk, model`);
  } catch { qExtModelMonth = null; }
  return qExtModelMonth;
}
// Keep legacy output weights for subscription attribution. The peer export also carries
// every token category, list prices and weighted totals for newer consumers.
const outputWeight = (model: string) => priceFor(model).output / BASELINE;
const MODEL_PARTS = ["input", "output", "cache_read", "cache_creation", "cache_creation_5m", "cache_creation_1h", "total"];
function modelParts(r: any): any { return Object.fromEntries(MODEL_PARTS.map(k => [k, r[k] || 0])); }
function effectiveTokens(r: any): number {
  const p = priceFor(r.model);
  const w1 = r.cache_creation_1h || 0;
  return ((r.input || 0) * p.input + (r.output || 0) * p.output
    + Math.max(0, (r.cache_creation || 0) - w1) * p.write5m
    + w1 * p.write1h + (r.cache_read || 0) * p.read) / BASELINE;
}


// Weighted output per local user since a limit window opened (resets_at minus its length), so the
// page can split each limit bar by who used it. Local transcripts only: claude.ai web/phone use
// and external peers have no per-minute model split here, so they are not attributed.
let qWindow: any = null, qWindowChecked = false;
function windowShares(resetsAt: string | null, windowSec: number): Record<string, number> | null {
  if (!db || !resetsAt) return null;
  if (!qWindowChecked) {
    qWindowChecked = true;
    try {
      if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get())
        qWindow = db.query("SELECT user, model, SUM(output) AS output FROM model_usage WHERE minute_utc >= ? AND model NOT LIKE 'gpt-%' GROUP BY user, model");
    } catch { qWindow = null; }
  }
  const end = Date.parse(resetsAt);
  if (!qWindow || !isFinite(end)) return null;
  const since = new Date(end - windowSec * 1000).toISOString().slice(0, 16);
  const out: Record<string, number> = {};
  try {
    for (const r of qWindow.all(since) as any[]) out[r.user] = (out[r.user] || 0) + (r.output || 0) * outputWeight(r.model);
  } catch { return null; }
  for (const u of Object.keys(out)) out[u] = Math.round(out[u]);
  return out;
}

// Latest claude.ai subscription rate-limit snapshot (the SHARED session + weekly limit everyone
// on this box draws down, written by subscription-collector.ts). Prepared lazily because
// subscription_samples only exists once a collector carrying that schema has run; a vanilla/old
// DB simply reports nothing. Returns the most recent sample, or null when unavailable.
let qSub: any = null;
let qSubChecked = false;
function latestSubscription() {
  if (!db) return null;
  if (!qSubChecked) {
    qSubChecked = true;
    try {
      const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='subscription_samples'").get();
      if (t) qSub = db.query("SELECT * FROM subscription_samples ORDER BY ts DESC LIMIT 1");
    } catch { qSub = null; }
  }
  if (!qSub) return null;
  try {
    const r = qSub.get() as any;
    if (!r) return null;
    // All windows are logged in subscription_samples, but the leaderboard surfaces only the Fable
    // per-model window (opus/sonnet/oauth_apps stay in the DB for later analysis, not on the page).
    let fable: { utilization: number | null; resets_at: string | null } | null = null;
    try {
      const ms = r.model_scoped ? JSON.parse(r.model_scoped) : [];
      const f = Array.isArray(ms) ? ms.find((m: any) => /fable/i.test(String(m?.display_name || ""))) : null;
      if (f) fable = { utilization: f.utilization ?? null, resets_at: f.resets_at ?? null };
    } catch { /* malformed JSON -> no fable window */ }
    return {
      subscription: r.subscription ?? null,
      five_hour: { utilization: r.five_hour_util ?? null, resets_at: r.five_hour_reset ?? null,
        by_user: windowShares(r.five_hour_reset, 5 * 3600) },
      seven_day: { utilization: r.seven_day_util ?? null, resets_at: r.seven_day_reset ?? null,
        by_user: windowShares(r.seven_day_reset, 7 * 86400) },
      fable,
      active_users: r.active_users ?? null,
      sampled_at: r.ts ?? null,
    };
  } catch { return null; }
}

// A portable snapshot of THIS instance's usage for a trusted peer to pull. Raw hourly
// buckets (last 45 days) + cumulative + meta per local user, so the puller reconstructs
// the same gauges against its own clock. Only local users are exported (external users
// are read from other tables), so peers never chain each other's data.
// Per-user per-month per-model output, for the weighted metric to travel with the export so a peer's
// board can weight it (not just count raw output). Lazy: model_usage may not exist on an old DB.
let qExportModels: any = null, qExportModelsChecked = false;
function exportModelsQuery() {
  if (qExportModelsChecked || !db) return qExportModels;
  qExportModelsChecked = true;
  try {
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get())
      qExportModels = db.query("SELECT substr(minute_utc,1,7) AS mk, model, sum(output) AS output FROM model_usage WHERE user = ? GROUP BY mk, model");
  } catch { qExportModels = null; }
  return qExportModels;
}

function buildExport() {
  if (!db) return { peer: OWNER, generated_at: new Date().toISOString(), users: [] };
  const cutoff = hourKeyOf(new Date(Date.now() - 45 * 24 * 3600e3));
  const mmq = modelMonthQuery();
  const byUserModels: Record<string, { mk: string; model: string; output: number }[]> = {};
  if (mmq) for (const r of mmq.all() as any[])
    (byUserModels[r.user] ??= []).push({ mk: r.mk, model: r.model, ...modelParts(r) });
  const users: any[] = [];
  for (const { user } of qUsers.all() as any[]) {
    const cum = (qCum.get(user) as any) || { input: 0, output: 0, cache_creation: 0, cache_read: 0, total: 0 };
    const meta = (qMeta.get(user) as any) || {};
    const hourly = (qHours.all(user) as any[])
      .filter((r) => r.hour_utc >= cutoff)
      .map((r) => ({ hour_utc: r.hour_utc, total: r.total, ...partsOf(r) }));
    users.push({
      user,
      name: cfg.names?.[user] || titleCase(user),
      cumulative: {
        input: cum.input, output: cum.output,
        cache_creation: cum.cache_creation, cache_read: cum.cache_read, total: cum.total,
      },
      meta: { sessions: meta.sessions || 0, models: meta.models || "[]", last_activity: meta.last_activity || null },
      hourly,
      // Per-month per-model output, so the puller can weight this row by model instead of
      // counting every token at 1. A peer reading an export without this block falls back to raw.
      models: byUserModels[user] || [],
    });
  }
  // exportCombinePeers: fold this instance's external peers into the owner's row, so a
  // puller sees one figure covering every machine the owner runs instead of one row per
  // machine. Off by default -- the no-chaining rule above still holds for ordinary peers.
  if (cfg.exportCombinePeers) mergePeersIntoOwner(users, cutoff);
  coverModelGaps(users);
  mergeExportGroups(users);
  for (const row of users) {
    const months: Record<string, number> = {};
    for (const m of row.models || []) months[m.mk] = (months[m.mk] || 0) + effectiveTokens(m);
    row.weighted_effective_total = Object.values(months).reduce((a, b) => a + b, 0);
    row.weighted_month_effective_total = months[new Date().toISOString().slice(0, 7)] || 0;
    row.weighted_months = months;
  }
  return { peer: cfg.exportName || OWNER, generated_at: new Date().toISOString(),
    weight_baseline: "claude-sonnet-5 output ($10/MTok) = 1 weighted token",
    model_prices: MODEL_PRICES, users };
}

// Sums external peer rows into the owner's export row: cumulative parts, hourly buckets
// keyed by hour_utc, session counts, the union of model ids, and the latest activity
// stamp. The peers track different machines, so no transcript is counted twice.
function mergePeersIntoOwner(users: any[], cutoff: string): void {
  const eq = ensureExt();
  if (!eq) return;
  let row = users.find((u) => u.user === OWNER);
  if (!row) {
    row = {
      user: OWNER,
      name: cfg.names?.[OWNER] || titleCase(OWNER),
      cumulative: zeroParts(),
      meta: { sessions: 0, models: "[]", last_activity: null },
      hourly: [],
    };
    users.push(row);
  }
  const byHour = new Map<string, any>();
  for (const h of row.hourly) byHour.set(h.hour_utc, h);
  const models = new Set<string>(JSON.parse(row.meta.models || "[]"));
  // Per-model output for the peers, so the merged row stays weightable. A peer still running an
  // export that predates the models block contributes nothing here; coverModelGaps() then carries
  // its output as unmetered, which the puller weights at 1 exactly as it does today.
  row.models ??= [];
  const emmq = externalModelMonthQuery();
  const extModels = emmq ? (emmq.all() as any[]) : [];
  for (const { peer, user } of eq.users.all() as any[]) {
    for (const r of extModels)
      if (r.peer === peer && r.user === user) row.models.push({ mk: r.mk, model: r.model, ...modelParts(r) });
    const cum = (eq.cum.get(peer, user) as any) || {};
    addParts(row.cumulative, cum);
    for (const r of eq.hours.all(peer, user) as any[]) {
      if (r.hour_utc < cutoff) continue;
      let b = byHour.get(r.hour_utc);
      if (!b) { b = { hour_utc: r.hour_utc, ...zeroParts() }; byHour.set(r.hour_utc, b); }
      addParts(b, r);
    }
    const meta = (eq.meta.get(peer, user) as any) || {};
    row.meta.sessions += meta.sessions || 0;
    for (const m of JSON.parse(meta.models || "[]")) models.add(m);
    if (meta.last_activity && (!row.meta.last_activity || meta.last_activity > row.meta.last_activity))
      row.meta.last_activity = meta.last_activity;
  }
  row.meta.models = JSON.stringify([...models].sort());
  row.hourly = [...byHour.values()].sort((a, b) => a.hour_utc.localeCompare(b.hour_utc));
}

// A puller weights a row from its models block ALONE and ignores raw output once that block is
// present, so a block covering only part of a row's output would undercount the rest to zero
// rather than to weight 1. Output the models rows miss -- hours older than per-model tracking, or
// a merged peer that has not shipped the models block yet -- is declared under a model id no
// weight table knows, which every puller falls back to weight 1 for. Sum of models per month
// therefore equals the hourly output the same month exports.
const UNMETERED_MODEL = "unmetered";
// exportGroups: { "<row id>": { "name": "...", "members": ["sam", ...] } }. Replaces the
// member rows in the export with one summed row, so a puller sees the group, not each
// member. The local board keeps one row per member. Runs after coverModelGaps so
// each member's unmetered gap is already in its models list. Model rows are summed by
// (month, model) because the puller's INSERT OR REPLACE keeps only the last duplicate.
function mergeExportGroups(users: any[]): void {
  for (const [id, g] of Object.entries<any>(cfg.exportGroups || {})) {
    const members = new Set<string>(g?.members || []);
    const rows = users.filter((u) => members.has(u.user));
    if (!rows.length) continue;
    const cumulative = zeroParts();
    const byHour = new Map<string, any>();
    const byModel = new Map<string, { mk: string; model: string; output: number }>();
    const models = new Set<string>();
    const meta = { sessions: 0, models: "[]", last_activity: null as string | null };
    for (const r of rows) {
      addParts(cumulative, r.cumulative);
      for (const h of r.hourly) {
        let b = byHour.get(h.hour_utc);
        if (!b) { b = { hour_utc: h.hour_utc, ...zeroParts() }; byHour.set(h.hour_utc, b); }
        addParts(b, h);
      }
      for (const m of r.models || []) {
        const k = `${m.mk}\u0000${m.model}`;
        const acc = byModel.get(k);
        if (acc) for (const field of MODEL_PARTS) (acc as any)[field] = ((acc as any)[field] || 0) + (m[field] || 0);
        else byModel.set(k, { mk: m.mk, model: m.model, ...modelParts(m) });
      }
      meta.sessions += r.meta.sessions || 0;
      for (const m of JSON.parse(r.meta.models || "[]")) models.add(m);
      if (r.meta.last_activity && (!meta.last_activity || r.meta.last_activity > meta.last_activity))
        meta.last_activity = r.meta.last_activity;
    }
    meta.models = JSON.stringify([...models].sort());
    const hourly = [...byHour.values()].sort((a, b) => (a.hour_utc < b.hour_utc ? -1 : 1));
    const row = { user: id, name: g.name || titleCase(id), cumulative, meta, hourly, models: [...byModel.values()] };
    users.splice(0, users.length, ...users.filter((u) => !members.has(u.user)), row);
  }
}

function coverModelGaps(users: any[]): void {
  for (const row of users) {
    const models: { mk: string; model: string; output: number }[] = row.models || [];
    if (!models.length) continue; // no model detail at all: the puller falls back to raw, weight 1
    const rawByMk: Record<string, number> = {};
    for (const h of row.hourly || []) {
      const mk = String(h.hour_utc).slice(0, 7);
      rawByMk[mk] = (rawByMk[mk] || 0) + (h.output || 0);
    }
    const covByMk: Record<string, number> = {};
    for (const m of models) covByMk[m.mk] = (covByMk[m.mk] || 0) + (m.output || 0);
    for (const mk of Object.keys(rawByMk)) {
      const gap = rawByMk[mk] - (covByMk[mk] || 0);
      if (gap > 0) models.push({ mk, model: UNMETERED_MODEL, output: gap });
    }
    row.models = models;
  }
}

function buildLeaderboard() {
  const now = new Date();
  const monthPrefix = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
  const hour0 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const hour_ms: number[] = [];
  for (let i = 0; i < HOURLY_HOURS; i++) hour_ms.push(hour0.getTime() - (HOURLY_HOURS - 1 - i) * 3600e3);

  const byMonth: Record<string, Record<string, Record<string, number>>> = {};
  // Weighted output per month per user, from model_usage at this fork's price weights, plus any
  // per-model output imported from external peers (keyed the same way as their board rows). A
  // user/month with raw output but no model rows falls back to raw output, weight 1.
  const wByMonth: Record<string, Record<string, number>> = {};
  const effectiveByMonth: Record<string, Record<string, number>> = {};
  const codexByMonth: Record<string, Record<string, number>> = {};
  const mmq = modelMonthQuery();
  if (mmq) for (const r of mmq.all() as any[]) {
    if (r.model.startsWith("gpt-")) (codexByMonth[r.mk] ??= {})[r.user] = (codexByMonth[r.mk][r.user] || 0) + (r.total || 0);
    (effectiveByMonth[r.mk] ??= {})[r.user] = (effectiveByMonth[r.mk][r.user] || 0) + effectiveTokens(r);
    if (!r.model.startsWith("gpt-")) (wByMonth[r.mk] ??= {})[r.user] = (wByMonth[r.mk][r.user] || 0) + (r.output || 0) * outputWeight(r.model);
  }
  const emmq = externalModelMonthQuery();
  if (emmq) for (const r of emmq.all() as any[]) {
    const k = extKey(r.peer, r.user);
    (wByMonth[r.mk] ??= {})[k] = (wByMonth[r.mk][k] || 0) + (r.output || 0) * outputWeight(r.model);
  }
  const weightedFor = (mk: string, user: string, rawOut: number) => {
    const w = wByMonth[mk]?.[user];
    return w != null ? w : rawOut;
  };
  const users: any[] = [];
  // A "<user>_work" row holds tokens run on an unbilled box login (transcripts.ts accountRouter).
  // The card shows the person's whole usage, so it folds into the user's own card; byMonth (the
  // split, the monthly chart) counts only the billed row.
  const present = new Set((qUsers.all() as any[]).map((r) => r.user as string));
  const bases = [...new Set([...present].map((u) => (isWorkUser(u) ? u.slice(0, -WORK_SUFFIX.length) : u)))];
  // Retired agents (cfg.leaderboardHide, stonkbot shut down 2026-11-06) get no card. Their output
  // still goes into byMonth, so the monthly split and its bills stay as they were.
  const hide = new Set<string>(cfg.leaderboardHide || []);
  for (const user of bases) {
    const hours = new Map<string, any>();
    const cum: Record<string, number> = zeroParts();
    const month = zeroParts();
    let sessions = 0, last: string | null = null;
    const models = new Set<string>();
    for (const row of [user, user + WORK_SUFFIX]) {
      if (!present.has(row)) continue;
      const billed = row === user;
      for (const r of qHours.all(row) as any[]) {
        let h = hours.get(r.hour_utc);
        if (!h) hours.set(r.hour_utc, h = zeroParts());
        addParts(h, r);
        const mk = r.hour_utc.slice(0, 7);
        if (billed) addParts(((byMonth[mk] ??= {})[user] ??= zeroParts()), r);
        if (mk === monthPrefix) addParts(month, r);
      }
      addParts(cum, (qCum.get(row) as any) || {});
      const meta = (qMeta.get(row) as any) || {};
      sessions += meta.sessions || 0;
      for (const m of JSON.parse(meta.models || "[]")) if (!String(m).startsWith("<")) models.add(m);
      if (meta.last_activity && (!last || Date.parse(meta.last_activity) > Date.parse(last))) last = meta.last_activity;
    }
    let active = false;
    if (last) { const t = Date.parse(last); if (!isNaN(t)) active = now.getTime() - t <= ACTIVE_MS; }
    if (hide.has(user)) continue;
    const mirror = hostMirror(user), plan = planAt(mirror.periods, now.getTime());
    users.push({
      user,
      name: cfg.names?.[user] || titleCase(user),
      // cfg.colors was documented in config.example.json but nothing ever read it: the
      // dashboard carried a hardcoded roster instead, so a fresh install showed another
      // operator's names. Send it per row and let the page fall back to its hash.
      color: cfg.colors?.[user] || null,
      host: (cfg.hosts || []).includes(user),
      billed: present.has(user),
      plan,
      tag: plan === "shared" ? null : mirrorPlanName(mirror, plan),
      output_5h: rolling(hours, "output", now),
      tokens_5h: rolling(hours, "total", now),
      output_total: cum.output,
      tokens_total: cum.total,
      sessions,
      models: [...models].sort(),
      last_used: last,
      active,
      spark: sparkSeries(hours, now, SPARK_HOURS),
      hourly: sparkSeries(hours, now, HOURLY_HOURS),
      hourly_parts: partsSeries(hours, now, HOURLY_HOURS),
      month_output: month.output,
      month_total: month.total,
      month_parts: partsOf(month),
      total_parts: partsOf(cum),
      spark_plans: sparkPlans(qPlanHours.all(user, hourKeyOf(new Date(now.getTime() - SPARK_HOURS * 3600e3))), now, SPARK_HOURS, mirror),
      hourly_all: sparkSeries(hours, now, HOURLY_HOURS),
    });
  }

  const allUsers = users.filter((u) => u.billed).map((u) => u.user);
  const nameOf = Object.fromEntries(users.map((u) => [u.user, u.name]));
  const months: any[] = [];
  for (const mk of Object.keys(byMonth).sort()) {
    const parts: Record<string, Record<string, number>> = {};
    const outs: Record<string, number> = {};
    const wtd: Record<string, number> = {};
    for (const u of allUsers) {
      parts[u] = byMonth[mk][u] || zeroParts();
      outs[u] = parts[u].total;
      wtd[u] = weightedFor(mk, u, parts[u].output);
    }
    const total = Object.values(outs).reduce((a, b) => a + b, 0);
    const wtotal = Object.values(wtd).reduce((a, b) => a + b, 0);
    // The subscription is split by WEIGHTED output, so a heavy-model user pays for the load they put
    // on the shared limit, not a flat per-token rate.
    const cents = splitCents(wtd, subUsdFor(mk) * 100);
    const rows = allUsers.map((u) => ({
      user: u, name: nameOf[u],
      total: outs[u], weighted_total: effectiveByMonth[mk]?.[u] ?? outs[u], output: parts[u].output, parts: partsOf(parts[u]),
      pct: total ? Math.round((1000 * outs[u]) / total) / 10 : 0,
      share_usd: cents[u] / 100,
    }));
    rows.sort((a, b) => b.total - a.total);
    months.push({ key: mk, label: monthLabel(mk), total, rows });
  }

  const cur: Record<string, number> = {};
  // Codex counts on the leaderboard but does not draw from the Claude subscription.
  for (const u of allUsers) cur[u] = Math.max(0, (byMonth[monthPrefix]?.[u]?.total || 0) - (codexByMonth[monthPrefix]?.[u] || 0));
  const curTotal = Object.values(cur).reduce((a, b) => a + b, 0);
  const curCents = splitCents(cur, subUsdFor(monthPrefix) * 100);
  for (const u of users) {
    if (!u.billed) { u.share_usd = null; u.month_pct = null; continue; }
    u.share_usd = curCents[u.user] / 100;
    u.month_pct = curTotal ? Math.round((1000 * cur[u.user]) / curTotal) / 10 : 0; // share of WEIGHTED output
  }

  // Weighted ("effective") figures alongside the raw ones, so the board can show what the usage
  // actually cost against the limit rather than treating every model's token as equal.
  const wt = weightedTotals();
  const weightedHours = new Map<string, Map<string, any>>();
  if (db && qWeighted) for (const r of db.query(`SELECT user, substr(minute_utc,1,13) AS hour, model,
    sum(input) AS input, sum(output) AS output, sum(cache_creation) AS cache_creation,
    sum(cache_creation_1h) AS cache_creation_1h, sum(cache_read) AS cache_read
    FROM model_usage WHERE minute_utc >= ? GROUP BY user, hour, model`).all(
      hourKeyOf(new Date(now.getTime() - HOURLY_HOURS * 3600e3))) as any[]) {
    const key = isWorkUser(r.user) ? r.user.slice(0, -WORK_SUFFIX.length) : r.user; // a _work row folds into its person's card
    let hours = weightedHours.get(key);
    if (!hours) weightedHours.set(key, hours = new Map());
    const b = hours.get(r.hour) || { total: 0 };
    b.total += effectiveTokens(r); hours.set(r.hour, b);
  }
  for (const u of users as any[]) {
    const [wb, ww] = [wt[u.user], wt[u.user + WORK_SUFFIX]];
    const w = wb && ww ? Object.fromEntries(Object.keys(wb).map((k) => [k, (wb as any)[k] + ((ww as any)[k] || 0)])) as typeof wb : wb || ww;
    const wh = weightedHours.get(u.user) || new Map();
    u.weighted_hourly = sparkSeries(wh, now, HOURLY_HOURS);
    u.weighted_tokens_5h = rolling(wh, "total", now);
    u.weighted_output = w ? w.output : null;
    u.weighted_month_output = w ? w.month_output : null;
    // Every category at its own model price, used by Weighted mode.
    u.weighted_effective_total = w ? w.effective_total : null;
    u.weighted_month_effective_total = w ? w.month_effective_total : null;
  }

  // External peers: shown on the board but deliberately NOT in the split above. They
  // carry an `external` flag (rendered as an "external" chip) and no share_usd, so the
  // fixed subscription bill stays divided only across the local users.
  const eq = ensureExt();
  if (eq) {
    for (const { peer, user } of eq.users.all() as any[]) {
      const hours = new Map<string, any>();
      for (const r of eq.hours.all(peer, user) as any[]) hours.set(r.hour_utc, r);
      const cum = (eq.cum.get(peer, user) as any) || { output: 0, total: 0, name: user };
      const meta = (eq.meta.get(peer, user) as any) || {};
      const last = meta.last_activity || null;
      let active = false;
      if (last) { const t = Date.parse(last); if (!isNaN(t)) active = now.getTime() - t <= ACTIVE_MS; }
      // Peers are outside the split, so their month figure is summed here rather than
      // coming from byMonth (which only holds local users).
      const month = zeroParts();
      for (const [hk, b] of hours) if (hk.slice(0, 7) === monthPrefix) addParts(month, b);
      users.push({
        user: extKey(peer, user),
        name: cum.name || user,
        host: false,
        external: true,
        peer,
        output_5h: rolling(hours, "output", now),
        tokens_5h: rolling(hours, "total", now),
        output_total: cum.output,
        tokens_total: cum.total,
        sessions: meta.sessions || 0,
        models: JSON.parse(meta.models || "[]").filter((m: string) => !String(m).startsWith("<")),
        last_used: last,
        active,
        spark: sparkSeries(hours, now, SPARK_HOURS),
        hourly: sparkSeries(hours, now, HOURLY_HOURS),
        hourly_parts: partsSeries(hours, now, HOURLY_HOURS),
        month_output: month.output,
        month_total: month.total,
        month_parts: partsOf(month),
        total_parts: partsOf(cum),
        share_usd: null,
        month_pct: null,
      });
    }
  }

  // Ranked on the full token count now, not output alone.
  users.sort((a, b) => (b.weighted_month_effective_total ?? b.month_total) - (a.weighted_month_effective_total ?? a.month_total));

  return {
    generated_at: now.toISOString().replace(/\.\d+Z$/, "+00:00"),
    window_hours: ROLLING_HOURS, gauge_max: GAUGE_MAX, subscription_usd: SUBSCRIPTION_USD,
    model_weights: Object.fromEntries(Object.entries(MODEL_PRICES).map(([m, pr]) => [m, pr.output / BASELINE])),
    weight_baseline: "claude-sonnet-5 output ($10/MTok) = 1 weighted token",
    month_label: monthLabel(monthPrefix), current_month: monthPrefix,
    months, hour_ms, spark_hours: SPARK_HOURS, users,
    subscription: latestSubscription(),
  };
}

function ownerFigure() {
  if (!db) return { output_5h: null, share_usd: null, month_label: null };
  const lb = buildLeaderboard();
  const me = lb.users.find((u: any) => u.user === OWNER) || {};
  return { output_5h: me.output_5h ?? null, share_usd: me.share_usd ?? null, month_label: lb.month_label };
}
// #endregion

// #region SSE live stream (push when the collector updates the DB)
const sseClients = new Set<ReadableStreamDefaultController>();
function broadcast() {
  const enc = new TextEncoder();
  for (const c of sseClients) { try { c.enqueue(enc.encode("data: tick\n\n")); } catch {} }
}
// At most one push every BROADCAST_MIN_MS. usage.db is in WAL mode and the WAL is written
// continuously while any session is running, so the old 300ms debounce pushed about three times a
// second: every open dashboard reloaded and re-rendered every chart at that rate, which burns CPU on
// every tab and rebuilt the SVG under the cursor, taking any open tooltip with it.
//
// A THROTTLE, not a longer debounce. clearTimeout on each write means a bigger debounce window would
// simply never elapse under a steady write load, and the dashboard would stop updating until the box
// went quiet. This fires on the leading edge after a lull (so an idle board is still immediate) and
// at most once per window during a burst.
const BROADCAST_MIN_MS = 3000;
let watchTimer: any = null;
let lastBroadcast = 0;
function scheduleBroadcast() {
  if (watchTimer) return; // a push is already pending; it will carry this write too
  const wait = Math.max(0, BROADCAST_MIN_MS - (Date.now() - lastBroadcast));
  watchTimer = setTimeout(() => { watchTimer = null; lastBroadcast = Date.now(); broadcast(); }, wait);
}
if (USAGE_PAGE) {
  try {
    // WAL writes land in usage.db-wal, so watch the whole DB directory.
    watch(dirname(DB_PATH), scheduleBroadcast);
  } catch (e) { console.error("db watch failed", e); }
}
// #endregion

// #region Web Push (VAPID) — generic notification path for the owner + local services
// Load or mint a VAPID keypair (persisted; regenerating would orphan every device).
let vapid: { publicKey: string; privateKey: string };
try {
  vapid = JSON.parse(await Bun.file(VAPID_FILE).text());
  if (!vapid?.publicKey || !vapid?.privateKey) throw new Error("bad vapid file");
} catch {
  vapid = webpush.generateVAPIDKeys();
  await Bun.write(VAPID_FILE, JSON.stringify(vapid, null, 2));
  try { await chmod(VAPID_FILE, 0o600); } catch {}
  console.log("generated VAPID keypair ->", VAPID_FILE);
}
webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);

// `cadence` marks a subscription that can take the every-15s status pushes. Only Android Chrome can:
// it updates a same-tag notification silently, so the stream costs one quiet tray entry. iOS alerts on
// most pushes, so a cadence stream there would buzz the phone every cycle. Unknown (an older
// subscription that predates the flag) is treated as NOT cadence-capable, so the worst case is the
// feature stays off for that device until it re-registers, never a phone buzzing every 15 seconds.
type PushSub = { endpoint: string; keys?: { p256dh: string; auth: string }; cadence?: boolean; ua?: string };
let subs: PushSub[] = [];
try { const s = JSON.parse(await Bun.file(SUBS_FILE).text()); if (Array.isArray(s)) subs = s; } catch {}
let subsSaveTimer: any = null;
function saveSubs() { clearTimeout(subsSaveTimer); subsSaveTimer = setTimeout(() => { Bun.write(SUBS_FILE, JSON.stringify(subs)).catch(() => {}); }, 200); }
function addSub(s: PushSub) {
  if (!s?.endpoint) return;
  const i = subs.findIndex((x) => x.endpoint === s.endpoint);
  // Re-registering an existing endpoint UPDATES its flags rather than being a no-op, so a device that
  // subscribed before the cadence flag existed picks it up the next time the app opens.
  if (i !== -1) { subs[i] = { ...subs[i], ...s }; saveSubs(); return; }
  subs.push(s); saveSubs();
}
function removeSub(endpoint: string) { const n = subs.length; subs = subs.filter((x) => x.endpoint !== endpoint); if (subs.length !== n) saveSubs(); }

type NotifPayload = { title: string; body?: string; url?: string; tag?: string; icon?: string; requireInteraction?: boolean; sessionId?: string; renotify?: boolean; silent?: boolean; status?: StatusPayload };
async function pushAll(payload: NotifPayload, opts?: { cadenceOnly?: boolean }): Promise<{ sent: number; pruned: number }> {
  const data = JSON.stringify(payload);
  const dead: string[] = [];
  const targets = opts?.cadenceOnly ? subs.filter((s) => s.cadence) : subs;
  await Promise.all(targets.map(async (s) => {
    // urgency:high tells the push service (FCM/Mozilla/APNs) to deliver immediately
    // instead of batching for power-saving, which is what made pushes feel slow.
    try { await webpush.sendNotification(s as any, data, { TTL: 120, urgency: "high" }); }
    catch (e: any) { const c = e?.statusCode; if (c === 404 || c === 410) dead.push(s.endpoint); }
  }));
  for (const d of dead) removeSub(d);
  countEvent(payload.tag === "ct-status" ? "push:status" : "push:other", targets.length);
  return { sent: targets.length, pruned: dead.length };
}

// Focus heartbeat: each open terminal POSTs the session it is actively watching so we
// can suppress a redundant prompt-finished push for a tab already on someone's screen.
// Keyed per session (not a single global) so multiple devices are handled correctly:
// any device watching session X keeps X "fresh", and it only becomes notifiable again
// once NO device has reported watching it within the window.
const ACTIVE_WINDOW_MS = 22000;
const watchedAt = new Map<string, number>();
function markWatched(id: string) {
  const now = Date.now();
  watchedAt.set(id, now);
  for (const [k, v] of watchedAt) if (now - v >= ACTIVE_WINDOW_MS) watchedAt.delete(k); // prune stale
}
function isWatched(id: string): boolean {
  const t = watchedAt.get(id);
  return t != null && Date.now() - t < ACTIVE_WINDOW_MS;
}

// Local services (loopback, no Remote-User header) and the authenticated owner may
// trigger notifications; a different authenticated user (guest via nginx) may not.
function notifyAllowed(req: Request): boolean {
  if (!GATE) return true;
  const hdr = req.headers.get("remote-user");
  return !hdr || hdr === OWNER;
}
// #endregion

// #region terminal sidecar helpers (unchanged behaviour, owner-gated)
type SessionRow = { id: string; created: number; attached: boolean };
async function runTmux(args: string[]): Promise<string> {
  const proc = Bun.spawn(["tmux", ...args], { env: { ...process.env, TMUX_TMPDIR: "/tmp" }, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}
function parseTmuxList(out: string): SessionRow[] {
  const rows: SessionRow[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [name, created, attached] = line.split("\t");
    rows.push({ id: name, created: parseInt(created, 10) || 0, attached: attached === "1" });
  }
  return rows;
}
async function tmuxSessions(): Promise<SessionRow[]> {
  // list-sessions can transiently fail or come back empty while the tmux server is
  // contended (e.g. a pane spawning/attaching as the browser reloads on a tab switch).
  // A spuriously-empty list, handed to the overlay, used to wipe the whole tab bar. So
  // retry once on empty/failure before believing there are genuinely no sessions.
  for (let attempt = 0; attempt < 2; attempt++) {
    let out = "";
    try { out = await runTmux(["list-sessions", "-F", "#{session_name}\t#{session_created}\t#{session_attached}"]); }
    catch { out = ""; }
    const rows = parseTmuxList(out);
    if (rows.length || attempt === 1) return rows;
    await new Promise((r) => setTimeout(r, 75)); // brief backoff, then re-query
  }
  return [];
}
async function lastAiTitle(tp: string): Promise<string | null> {
  try {
    const f = Bun.file(tp); const size = f.size; const TAIL = 1024 * 1024;
    const text = await f.slice(size > TAIL ? size - TAIL : 0).text();
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('"type":"ai-title"')) {
        try { const o = JSON.parse(lines[i]); if (o.aiTitle) return String(o.aiTitle); } catch {}
      }
    }
  } catch {}
  return null;
}
async function titleForSession(name: string): Promise<string | null> {
  try {
    const meta = await Bun.file(join(REG_DIR, `${name}.json`)).json();
    if (meta?.transcript_path) { const t = await lastAiTitle(meta.transcript_path); if (t) return t; }
  } catch {}
  return null;
}
async function stateForSession(name: string): Promise<string> {
  try {
    const s = (await Bun.file(join(REG_DIR, `${name}.state`)).text()).trim();
    if (s === "thinking" || s === "waiting" || s === "done" || s === "seen") return s;
  } catch {}
  return "seen";
}
// #region conversation history (like /resume) — list the owner's past transcripts
function listTranscripts(): { path: string; sessionId: string; project: string; mtime: number }[] {
  const base = cfg.dataDir;
  const out: any[] = [];
  // Automation/agents (stonkbot, sleeper, ...) run their own `claude --print` under
  // these dirs; exclude them so history shows only the owner's interactive chats.
  const exclude: string[] = [];
  for (const dirs of Object.values(cfg.extraUsers || {})) for (const d of dirs as string[]) exclude.push(d);
  let projs;
  try { projs = readdirSync(base, { withFileTypes: true }); } catch { return out; }
  for (const p of projs) {
    if (!p.isDirectory()) continue;
    if (p.name.startsWith("-tmp-")) continue; // skip scratch/ephemeral cwds
    const pdir = join(base, p.name);
    if (exclude.some((d) => pdir === d || pdir.startsWith(d + "/"))) continue;
    let files;
    try { files = readdirSync(pdir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const fp = join(pdir, f);
      let st;
      try { st = statSync(fp); } catch { continue; }
      out.push({ path: fp, sessionId: f.slice(0, -6), project: p.name, mtime: st.mtimeMs });
    }
  }
  return out;
}

// Pull a display title (Claude's ai-title, else the first real user message) and the
// session's original cwd from a transcript.
async function convMeta(path: string): Promise<{ title: string | null; cwd: string | null }> {
  const title = await lastAiTitle(path);
  let cwd: string | null = null;
  let first: string | null = null;
  try {
    const head = await Bun.file(path).slice(0, 65536).text();
    for (const line of head.split("\n")) {
      if (!line.trim()) continue;
      let d: any;
      try { d = JSON.parse(line); } catch { continue; }
      if (!cwd && d.cwd) cwd = d.cwd;
      if (!first && d.type === "user") {
        const c = d.message?.content;
        let txt = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ") : "";
        txt = (txt || "").trim();
        if (txt && !txt.startsWith("<")) first = txt.replace(/\s+/g, " ").slice(0, 100);
      }
      if (cwd && first) break;
    }
  } catch {}
  return { title: title || first, cwd };
}
// #endregion

async function allocateId(): Promise<number> {
  let counter = 1;
  try { counter = parseInt(await Bun.file(COUNTER_FILE).text(), 10) || 1; } catch {}
  let maxNum = 1;
  for (const s of await tmuxSessions()) { const n = parseInt(s.id, 10); if (String(n) === s.id && n > maxNum) maxNum = n; }
  const next = Math.max(counter, maxNum) + 1;
  await Bun.write(COUNTER_FILE, String(next));
  return next;
}
async function readTheme(): Promise<string> {
  try { const t = (await Bun.file(SETTINGS).json()).theme; return t === "light" ? "light" : "dark"; } catch { return "dark"; }
}
async function writeTheme(theme: string): Promise<void> {
  const obj = JSON.parse(await Bun.file(SETTINGS).text());
  obj.theme = theme;
  const tmp = SETTINGS + ".tmp";
  await Bun.write(tmp, JSON.stringify(obj, null, 2) + "\n");
  await rename(tmp, SETTINGS);
}
// Newly-minted tabs: the id is allocated before the browser reattaches and tmux
// actually creates the session, so /sessions wouldn't list it for a few seconds.
// Track pending ids so the chip shows instantly, then hand off to the real session.
const PENDING_TTL_MS = 45000;
const pending = new Map<string, number>(); // id -> created (unix seconds)

// Strict: require nginx's Remote-User to equal the owner. nginx sets it per-user on
// every /_paste route, but a direct cross-container request has no such header, so
// guests can't reach each other's sidecars on the shared docker bridge.
function allowed(req: Request): boolean { return !GATE || req.headers.get("remote-user") === OWNER; }
function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  for (const o of cfg.corsOrigins || []) if (origin === o) return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", Vary: "Origin" };
  return {};
}
// #endregion

// #region spawn a detached worker (POST /sessions/spawn)
// A spawn is an /app chat (app-server.ts startSpawned): one process, owned by this server, listed in
// the chat page. `claude-spawn` is a thin client of this route. Default working dir when a spawn
// names none: the host's files root or a guest's /workspace (cfg.spawnCwd). Falls back to HOME.
const SPAWN_CWD: string = cfg.spawnCwd || HOME;
// #endregion

// External network connections (OpenVPN + Tailscale). Inert unless cfg.netApplyHelper
// is set -> the overlay hides the whole Connections UI on a vanilla install.
const conns = new Connections(STATE_DIR, cfg.netApplyHelper);

// #region chat-app front-end (the "looks like the Claude app" interface, /app*)
// Only the owner reaches it (gateTerminal). Guest sidecars set usagePage:false but this
// is independent of that; guests simply never get an /app route in the router. Model list
// is config-overridable; the ids are CLI/SDK model aliases resolved at query time.
// Quick picks (shown in the model menu) — versioned ids so the label shows the version.
const APP_MODELS: { id: string; label: string }[] = cfg.appModels || [
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5" },
];
// "Other…" list (older / more versions) — shown in a dialog behind the Other option.
// The full "Other models" dialog list. Shown alongside the live probe's quick-picks so every model is
// selectable even when a box's CLI probe reports a shorter menu (a guest missing Fable / Opus 4.8).
// The id is passed straight to --model, so a model the probe omitted still works.
const APP_MORE_MODELS: { id: string; label: string }[] = cfg.appMoreModels || [
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-fable-5", label: "Fable 5" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-opus-5", label: "Opus 5" },
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-opus-4-7", label: "Opus 4.7" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5" },
];
// Built-in MCP servers every /app chat gets ({name: McpServerConfig}). Off unless configured: the
// upstream google and shop servers are hardwired to another host, and this box connects Google and
// Slack through the Connections page instead.
setBuiltinMcp(cfg.appBuiltinMcp);
reserveMcpNames(builtinMcpNames());
const appCtx: AppCtx = {
  codexWindowShares: (reset, seconds) => codexWindowShares(db, reset, seconds, outputWeight, cfg.codexGuestUsageLog || "/var/lib/ct-guest-gate/codex-usage.jsonl"),
  sharedTools: cfg.appGuest ? undefined : { url: `http://127.0.0.1:${PORT}`, owner: OWNER, vault: join(HOME, "vault") },
  allowed,
  cors,
  publicDir: PUBLIC_DIR,
  dataDir: cfg.dataDir,
  historyHide: cfg.historyHide || [],
  // Agent/automation project dirs (billed to a non-owner extraUser, e.g. stonkbot/sleeper): hide
  // them wholesale from the chat-app list, same as listTranscripts() does for the terminal drawer.
  hideProjectDirs: (() => { const a: string[] = []; for (const dirs of Object.values(cfg.extraUsers || {})) for (const d of dirs as string[]) a.push(d); return a; })(),
  defaultCwd: SPAWN_CWD,
  // Roots the chat app may serve files from, on top of each conversation's own cwd. Owner-gated
  // already (appRoutes requires Remote-User == OWNER), so this is a traversal guard, not an auth
  // boundary. Defaults to the owner's home; set cfg.downloadRoots to add the data volumes Claude
  // actually writes to. A guest container leaves it unset and keeps the cwd-only behaviour.
  downloadRoots: (cfg.downloadRoots as string[] | undefined) || [HOME],
  models: APP_MODELS,
  moreModels: APP_MORE_MODELS,
  // Guest instances (the FTC team accounts): no Fable, a fixed default model, chat-only UI.
  guest: !!cfg.appGuest,
  defaultModel: typeof cfg.appDefaultModel === "string" ? cfg.appDefaultModel : undefined,
  maxEffort: typeof cfg.appMaxEffort === "string" ? cfg.appMaxEffort : undefined,
  codexModels: Array.isArray(cfg.appCodexModels) ? (cfg.appCodexModels as string[]) : undefined, // GPT ids a guest may use via ct-guest-gate
  noDelete: !!cfg.appNoDelete, // refuse /app/api/delete and delete-from (FTC accounts)
  board: !!cfg.appBoard, // the team to-do board window and /app/api/board (board.ts)
  sketchDir: typeof cfg.appSketchDir === "string" ? cfg.appSketchDir : undefined, // Sketchpad window + /app/api/sketches
  inventoryFile: typeof cfg.appInventoryFile === "string" ? cfg.appInventoryFile : undefined, // Parts Inventory window + /app/api/inventory
  favoritesFile: join(STATE_DIR, "claude-app-favorites.json"),
  titlesFile: join(STATE_DIR, "claude-app-titles.json"),
  readsFile: join(STATE_DIR, "claude-app-reads.json"),
  autoTitlesFile: join(STATE_DIR, "claude-app-autotitles.json"),
  mcpFile: join(STATE_DIR, "claude-app-mcp.json"),
  claudeDir: join(HOME, ".claude"),
  configPath: CONFIG_PATH,
  // Rolling 5-hour output tokens for the owner + a link to the usage dashboard, for the app's
  // usage chip (mirrors the terminal-side usage view). Null when there's no usage DB.
  ownerUsage: () => {
    if (!db) return null;
    try {
      const hours = new Map<string, any>();
      for (const r of qHours.all(OWNER) as any[]) hours.set(r.hour_utc, { total: r.total, output: r.output });
      return { output5h: rolling(hours, "output", new Date(), 5), url: cfg.usageUrl || "/usage/" };
    } catch { return null; }
  },
  // Count of LOCAL users active in the last ~15 min (same window the board uses). The shared
  // plan limit is account-wide, so "2+ active" means the session limit is genuinely contended.
  activeUsers: () => {
    if (!db) return null; // no usage DB (guest sidecar): count is unknown, not zero
    try {
      const now = Date.now();
      let n = 0;
      for (const { user } of qUsers.all() as any[]) {
        if (isWorkUser(user)) continue; // another plan: not contending for the shared limit
        const meta = qMeta.get(user) as any;
        const t = meta?.last_activity ? Date.parse(meta.last_activity) : NaN;
        if (!isNaN(t) && now - t <= ACTIVE_MS) n++;
      }
      return n;
    } catch { return null; }
  },
  subscriptionWarnPct: Number(cfg.subscriptionWarnPct) || 70,
  // Hands-free voice: loopback Whisper (STT) + Kokoro (TTS) sidecars. Present only when
  // configured, so a vanilla install (and guest sidecars) simply never show the mic.
  sttUrl: cfg.sttUrl || (cfg.voice ? "http://127.0.0.1:7801" : undefined),
  ttsUrl: cfg.ttsUrl || (cfg.voice ? "http://127.0.0.1:7802" : undefined),
  // ElevenLabs replaces Kokoro for voice out once `elevenLabs.keyFile` is readable and at least
  // one voice is listed. The key stays in a root:ctuser file for the same reason as EXPORT_TOKEN.
  elevenLabs: (() => {
    const el = cfg.elevenLabs;
    if (!el?.keyFile || !el.voices?.length) return undefined;
    try { return { key: readFileSync(el.keyFile, "utf8").trim(), model: el.model || "eleven_v4_turbo", voices: el.voices }; }
    catch (e) { console.error(`elevenLabs.keyFile ${el.keyFile} unreadable, using Kokoro:`, e); return undefined; }
  })(),
  // Claude asked a question with no client streaming that conversation: push the owner so the
  // turn doesn't hang unseen. Suppressed when a device is actively watching that session.
  notifyAsk: (info) => {
    if (isWatched(info.sessionId)) return;
    const body = info.question.length > 160 ? info.question.slice(0, 157) + "…" : info.question;
    void pushAll({
      title: "Claude has a question",
      body,
      url: "/app?c=" + encodeURIComponent(info.sessionId),
      tag: "ask-" + info.sessionId,
      sessionId: info.sessionId,
      requireInteraction: true,
    });
  },
};
// Status push: one coalesced, silently-updating notification while agents work, which is also the
// service worker's wake-up to pull transcript deltas into the offline cache. Android-only by design
// (see the `cadence` flag above). Cadence is a battery-vs-freshness dial: at 15s the cache is never
// more than a cycle behind, and nothing is sent at all while everything is idle.
const STATUS_PUSH_SECONDS: number = Number(cfg.statusPushSeconds) > 0 ? Number(cfg.statusPushSeconds) : 15;
if (cfg.statusPush !== false) {
  startStatusPush({
    intervalMs: STATUS_PUSH_SECONDS * 1000,
    snapshot: () => liveActivity(),
    push: (p) => {
      // Suppress only what you are already looking at, not the whole push. A conversation on your screen
      // is streaming over SSE and writing its own cache, so it needs neither a delta pull nor a tray
      // line; every OTHER conversation still does. This used to drop the entire push when any single
      // advanced conversation was being watched, which lost the updates for the ones you could not see.
      const unwatched = p.convs.filter((id) => !isWatched(id));
      if (p.convs.length > 0 && unwatched.length === 0) {
        console.log(`[status] suppressed (all ${p.convs.length} watched) working=${p.working} waiting=${p.waiting}`);
        return; // everything that moved is on your screen
      }
      // Same shape as the [turn] log, so `journalctl -u claude-terminal.service | grep '\[status\]'`
      // shows exactly what went out and to how many devices. sent=0 means no cadence-capable device is
      // subscribed, which is a very different problem from the push not firing at all.
      void pushAll({
        title: p.title, body: p.body, url: "/app", tag: "ct-status",
        // renotify stays off: a same-tag replacement with renotify:false updates with no sound or
        // vibration, which is the whole reason this cadence is tolerable.
        // Only the unwatched conversations get a delta pull; the watched one is caching itself.
        renotify: false, silent: true, status: { ...p, convs: unwatched },
      }, { cadenceOnly: true }).then((r) => {
        console.log(`[status] ${p.idle ? "idle" : "live"} working=${p.working} waiting=${p.waiting} finished=${p.finished} warm=${unwatched.length}/${p.convs.length} sent=${r.sent} pruned=${r.pruned}`);
      });
    },
  });
}
// #endregion

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  // Bun defaults idleTimeout to 10 SECONDS and kills any connection quiet for that long. The chat
  // app's SSE streams sit idle between turns and their keepalive ping is every 20s, so the server
  // was killing every stream before its own keepalive could ever fire: the client saw the socket
  // drop, waited out `retry: 3000`, reconnected, and repeated forever. That reads as "I keep going
  // offline" on a perfectly good wired LAN (1058 stream opens in one hour). Well above the ping.
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    // Battery diagnostics: the service worker tags its background delta pulls with src=sw.
    if (url.searchParams.get("src") === "sw") countEvent("sw:delta");

    // Chat-app front-end (/app*). Returns null for non-app paths so the rest still matches.
    const appRes = await appRoutes(req, path, appCtx);
    if (appRes) return appRes;

    // Deterministic live push: the collector POSTs here after it commits usage.db.
    // The server binds 127.0.0.1 only, so this is inherently localhost-only.
    if (req.method === "GET" && path === "/ration") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      return Response.json(readRation() ?? { active: false }, { headers: cors(req) });
    }
    // The tab bar's usage figure. Always answers; terminal-only guests get nulls.
    if (req.method === "GET" && path === "/usage") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      return Response.json(ownerFigure(), { headers: cors(req) });
    }

    // #region usage dashboard (public) — only when this instance hosts it
    if (USAGE_PAGE) {
      if (req.method === "POST" && path === "/internal/tick") { broadcast(); return new Response("ok"); }
      if (req.method === "GET" && path === "/usage/api") {
        return Response.json(buildLeaderboard(), { headers: { "Cache-Control": "no-store", ...cors(req) } });
      }
      // Read-only usage export for a trusted peer to pull (another claude-terminal
      // instance). Disabled (404) unless cfg.exportToken is set; then gated by that
      // token via Authorization: Bearer <token> or ?token=<token>. Served under the
      // already-public /usage/ path, so the token is the only thing protecting it.
      if (req.method === "GET" && path === "/usage/export") {
        const tok = EXPORT_TOKEN;
        if (!tok) return new Response("export disabled", { status: 404 });
        const auth = req.headers.get("authorization") || "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const qtok = new URL(req.url).searchParams.get("token") || "";
        if (bearer !== tok && qtok !== tok) return new Response("unauthorized", { status: 401 });
        return Response.json(buildExport(), { headers: { "Cache-Control": "no-store", ...cors(req) } });
      }
      // Cloud cost split (second dashboard section). Reads cloud_cost.db via its own
      // module; answers { available:false, ... } gracefully until the collector has samples.
      if (req.method === "GET" && path === "/usage/cost/api") {
        let report: any;
        try { report = buildCostReport(cfg); }
        catch (e: any) { report = { available: false, reason: String(e?.message || e) }; }
        return Response.json(report, { headers: { "Cache-Control": "no-store", ...cors(req) } });
      }
      if (req.method === "GET" && path === "/usage/stream") {
        const stream = new ReadableStream({
          start(controller) {
            sseClients.add(controller);
            controller.enqueue(new TextEncoder().encode("retry: 5000\ndata: hello\n\n"));
          },
          cancel() {},
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } });
      }
      if (req.method === "GET" && path === "/usage/") {
        return new Response(Bun.file(join(PUBLIC_DIR, "index.html")), { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      if (req.method === "GET" && path.startsWith("/usage/")) {
        const rel = path.slice("/usage/".length);
        if (rel && !rel.includes("..") && !rel.includes("/")) {
          const f = Bun.file(join(PUBLIC_DIR, rel));
          if (await f.exists()) return new Response(f);
        }
        return new Response("Not Found", { status: 404 });
      }
    }
    // #endregion

    // #region terminal sidecar (owner-gated where noted)
    // Battery diagnostics (battery-stats.ts). The beacon carries the owner's cookie like any request.
    if (req.method === "POST" && path === "/bstats") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      try { recordSample(await req.json()); } catch { /* malformed beacon */ }
      return new Response(null, { status: 204 });
    }
    if (req.method === "GET" && path === "/bstats/report") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      const hours = Math.min(336, Math.max(1, Number(url.searchParams.get("hours")) || 24));
      return Response.json(buildReport(hours), { headers: { "Cache-Control": "no-store" } });
    }
    if (req.method === "GET" && path === "/overlay.js") {
      // The injected tag carries ?v=<n>, so a new overlay gets a new URL. That makes it
      // safe to cache hard here and saves a revalidation round trip on every page load.
      // Bump ?v= in ttyd/index.html when overlay.js or bstats-client.js changes.
      // The counters must patch WebSocket before the overlay's own patch captures ttyd's socket.
      const js = (await Bun.file(bstatsClientPath).text()) + "\n" + (await Bun.file(overlayPath).text());
      return new Response(js, { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable" } });
    }

    // #region PWA (installable app) — manifest, service worker, icons. Ungated
    // (non-sensitive static assets; the vhost is already behind Authelia).
    if (req.method === "GET" && path === "/manifest.webmanifest") {
      return Response.json({
        name: APP_NAME, short_name: APP_SHORT, id: "/",
        // "?home=1" marks a cold launch so the overlay can reopen the last surface (terminal or
        // /app) without bouncing normal in-app navigation. Scope/id stay "/" (same installed app).
        start_url: "/?home=1", scope: "/",
        display: "standalone", display_override: ["standalone", "fullscreen", "minimal-ui"],
        orientation: "any", background_color: BG_COLOR, theme_color: THEME_COLOR,
        icons: [
          { src: "/_ct/pwa/icon-192.png?v=6", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/_ct/pwa/icon-512.png?v=6", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/_ct/pwa/icon-maskable-192.png?v=6", sizes: "192x192", type: "image/png", purpose: "maskable" },
          { src: "/_ct/pwa/icon-maskable-512.png?v=6", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      }, { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" } });
    }
    if (req.method === "GET" && path === "/sw.js") {
      // Registered at scope "/", so it must advertise the wider scope. nginx passes
      // this response header through unchanged.
      // Stamp the current build into the cache name so a deploy always rotates the app-shell cache.
      // Read fresh each request (like /app/api/version) so a rebuild alone ships it, with no restart.
      let sw = await Bun.file(swPath).text();
      let build = "dev";
      try { build = (await Bun.file(join(PUBLIC_DIR, "app", "version.txt")).text()).trim() || "dev"; } catch { /* no built app */ }
      sw = sw.replaceAll("%BUILD%", build);
      return new Response(sw, { headers: { "Content-Type": "application/javascript; charset=utf-8", "Service-Worker-Allowed": "/", "Cache-Control": "no-cache" } });
    }
    if (req.method === "GET" && path.startsWith("/pwa/")) {
      const rel = path.slice("/pwa/".length);
      if (rel && !rel.includes("..") && !rel.includes("/")) {
        const f = Bun.file(join(PWA_DIR, rel));
        if (await f.exists()) {
          const dot = rel.lastIndexOf(".");
          const mime = PWA_MIME[rel.slice(dot).toLowerCase()] || "application/octet-stream";
          return new Response(f, { headers: { "Content-Type": mime, "Cache-Control": "public, max-age=86400" } });
        }
      }
      return new Response("Not Found", { status: 404 });
    }
    // #endregion

    // #region Web Push subscription + notification endpoints
    if (req.method === "GET" && path === "/vapidPublicKey") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      return Response.json({ key: vapid.publicKey }, { headers: cors(req) });
    }
    if (req.method === "POST" && path === "/subscribe") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      if (!body?.endpoint) return new Response("Bad subscription", { status: 400 });
      addSub({ endpoint: String(body.endpoint), keys: body.keys, cadence: !!body.cadence, ua: body.ua ? String(body.ua).slice(0, 200) : undefined });
      return Response.json({ ok: true, subscribed: subs.length }, { headers: cors(req) });
    }
    if (req.method === "POST" && path === "/unsubscribe") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      if (body?.endpoint) removeSub(String(body.endpoint));
      return Response.json({ ok: true, subscribed: subs.length }, { headers: cors(req) });
    }
    if (req.method === "POST" && path === "/active") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      if (body?.id != null) markWatched(String(body.id));
      // Device-reported safe-area values, so a layout problem on a phone can be read off
      // the log here instead of guessed at from a screenshot.
      if (body?.inset) {
        const i = body.inset;
        console.log(`[inset] id=${body.id} top=${i.top} bottom=${i.bottom} standalone=${i.standalone} innerH=${i.ih} screenH=${i.sh} ua=${(req.headers.get("user-agent")||"").slice(0,60)}`);
      }
      return Response.json({ ok: true }, { headers: cors(req) });
    }
    // Generic: anything the owner (or a local service like stonkbot) wants to push.
    // { title, body?, url?, tag?, icon?, requireInteraction?, sessionId? }
    if (req.method === "POST" && path === "/notify") {
      if (!notifyAllowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const title = String(body.title ?? body.message ?? "").slice(0, 120) || "Claude";
      const payload: NotifPayload = {
        title,
        body: body.body != null ? String(body.body).slice(0, 500) : "",
        url: body.url ? String(body.url) : "/",
        tag: body.tag ? String(body.tag) : undefined,
        icon: body.icon ? String(body.icon) : undefined,
        requireInteraction: !!body.requireInteraction,
        sessionId: body.sessionId ? String(body.sessionId) : undefined,
      };
      const res = await pushAll(payload);
      return Response.json({ ok: true, ...res }, { headers: cors(req) });
    }
    // Hook-driven prompt-finished / waiting-for-input push. Suppressed when you are
    // actively watching that exact tab (focus heartbeat), so you only get pinged
    // when you're away or looking at a different session.
    if (req.method === "POST" && path === "/notify/session") {
      if (!notifyAllowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const id = String(body.id || "");
      const kind = String(body.kind || "done");
      if (!id) return new Response("Missing id", { status: 400 });
      // A question waiting on you is worth the push even with the tab on screen. A
      // finished turn is not, so only that one stays suppressed while you are watching.
      if (kind !== "waiting" && isWatched(id)) {
        return Response.json({ ok: true, suppressed: true });
      }
      // `app: true` comes from ct-hook in an /app chat: `id` is then the conversation id, and the hook
      // sends the chat title and the start of the reply, since there is no tab-registry entry to read.
      const app = body.app === true;
      // A `claude -p` started from inside a chat inherits the chat's sdk-ts entrypoint, so its Stop
      // hook also reports here, under its own session id. That session is not a chat: the push showed
      // its output and tapping it opened nothing that held the text. Only chats this sidecar runs count.
      if (app && !getLiveConv(id)) return Response.json({ ok: true, suppressed: true, reason: "not a chat" });
      const t = app
        ? [body.chat, body.reply].filter(Boolean).map(String).join(": ").slice(0, 300) || "Chat"
        : (await titleForSession(id)) || `Session ${id}`;
      const title = kind === "waiting" ? "⏳ Waiting for input" : "✅ Turn finished";
      const res = await pushAll({
        title, body: t, url: (app ? "/app?c=" : "/app?arg=") + encodeURIComponent(id),
        tag: "sess-" + id, sessionId: id, requireInteraction: kind === "waiting",
      });
      return Response.json({ ok: true, ...res });
    }
    // #endregion
    if (req.method === "POST" && path === "/upload") {
      const ct = req.headers.get("content-type") || "";
      if (!ct.startsWith("multipart/form-data")) return new Response("Expected multipart/form-data", { status: 400 });
      const form = await req.formData();
      const file = form.get("image");
      if (!(file instanceof File)) return new Response("Missing 'image' field", { status: 400 });
      if (file.size > MAX_BYTES) return new Response("File too large", { status: 413 });
      const ext = MIME_EXT[file.type];
      if (!ext) return new Response(`Unsupported type: ${file.type}`, { status: 415 });
      const savePath = join(UPLOAD_DIR, `${randomUUID()}.${ext}`);
      await Bun.write(savePath, file);
      return Response.json({ path: savePath });
    }
    if (req.method === "GET" && path === "/sessions") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      const rows = await tmuxSessions();
      // Fold in pending (just-created) tabs that tmux hasn't materialised yet; drop
      // any that have since gone live or timed out (opened tab was abandoned).
      const liveIds = new Set(rows.map((r) => r.id));
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [pid, created] of [...pending]) {
        if (liveIds.has(pid) || (nowSec - created) * 1000 > PENDING_TTL_MS) { pending.delete(pid); continue; }
        rows.push({ id: pid, created, attached: false });
      }
      // Title standard: use Claude's ai-title once the conversation has one; until
      // then a numeric tab (main "1" or a freshly-opened one) reads "New Tab", and a
      // named session falls back to its name.
      const withTitles = await Promise.all(rows.map(async (r) => {
        const ai = await titleForSession(r.id);
        const title = ai || (/^\d+$/.test(r.id) ? "New Tab" : r.id);
        const state = await stateForSession(r.id);
        // ct-hook writes "thinking" on UserPromptSubmit only, so the state file's mtime is when the
        // current turn started. The desktop taskbar ticks its "running for" timer from it.
        let since: number | undefined;
        if (state === "thinking") { try { since = Math.round(statSync(join(REG_DIR, `${r.id}.state`)).mtimeMs); } catch {} }
        return { id: r.id, title, state, created: r.created, attached: r.attached, ...(since ? { since } : {}) };
      }));
      // Creation order, and nothing else. Session "1" used to be pinned to the front,
      // which meant a bare-URL visit put an untouched "New Tab" ahead of every real
      // session and kept it there. New tabs belong at the end, next to the "+".
      withTitles.sort((a, b) => a.created - b.created);
      return Response.json(withTitles, { headers: cors(req) });
    }
    if (req.method === "GET" && path === "/history") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      const all = listTranscripts().sort((a, b) => b.mtime - a.mtime).slice(0, 60);
      const rows = await Promise.all(all.map(async (t) => {
        const m = await convMeta(t.path);
        return { sessionId: t.sessionId, title: m.title, cwd: m.cwd, mtime: Math.floor(t.mtime) };
      }));
      const hide: string[] = cfg.historyHide || [];
      return Response.json(
        rows.filter((r) => r.title && !hide.some((h) => (r.cwd || "").startsWith(h))),
        { headers: cors(req) },
      );
    }

    if (req.method === "POST" && path === "/sessions/new") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {};
      try { body = await req.json(); } catch {}
      const id = String(await allocateId());
      if (body.resume) {
        // the ttyd wrapper consumes this to run `claude --resume <id>` in the right cwd
        const line = `${String(body.resume)}\t${String(body.cwd || "")}`;
        try { await Bun.write(join(REG_DIR, `${id}.resume`), line); } catch {}
      }
      pending.set(id, Math.floor(Date.now() / 1000)); // show it immediately
      return Response.json({ id }, { headers: cors(req) });
    }
    // Spin off a NEW chat running a fresh Claude on a task. It is an /app chat, not a terminal tab.
    if (req.method === "POST" && path === "/sessions/spawn") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const prompt = String(body.prompt ?? "").trim();
      if (!prompt) return new Response("Missing prompt", { status: 400 });
      const cwd = body.cwd ? String(body.cwd) : SPAWN_CWD;
      const name = body.name ? String(body.name).replace(/[^A-Za-z0-9_-]/g, "") : undefined;
      // Model alias or full id (opus, fable, claude-fable-5-1). Same charset the CLI accepts.
      const model = body.model ? String(body.model).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) : undefined;
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return new Response(`cwd is not a directory: ${cwd}`, { status: 400 });
      const res = startSpawned(appCtx, { prompt, cwd, name, model: model || undefined });
      // id = the spawn name (what claude-spawn prints and the parent's spawn card links by).
      return Response.json({ id: res.name, sessionId: res.id }, { headers: cors(req) });
    }
    if (req.method === "POST" && path === "/sessions/close") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const id = String(body.id || "");
      if (!id) return new Response("Missing id", { status: 400 });
      await runTmux(["kill-session", "-t", id]);
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && path === "/sessions/seen") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const id = String(body.id || "");
      if (id) {
        try { const sf = join(REG_DIR, `${id}.state`); const cur = (await Bun.file(sf).text()).trim(); if (cur === "done") await Bun.write(sf, "seen"); } catch {}
      }
      return Response.json({ ok: true });
    }
    if (req.method === "GET" && path === "/theme") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      return Response.json({ theme: await readTheme() }, { headers: cors(req) });
    }
    if (req.method === "POST" && path === "/theme") {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      let body: any = {}; try { body = await req.json(); } catch {}
      const theme = String(body.theme || "");
      if (theme !== "dark" && theme !== "light") return new Response("Bad theme", { status: 400 });
      await writeTheme(theme);
      return Response.json({ ok: true, theme });
    }
    // #endregion

    // #region external network connections (OpenVPN + Tailscale) — owner-gated
    // The overlay only shows the UI when GET /connections reports enabled:true.
    if (path === "/connections" || path.startsWith("/connections/")) {
      if (!allowed(req)) return new Response("Forbidden", { status: 403 });
      if (!conns.enabled()) return Response.json({ enabled: false }, { headers: cors(req) });
      try {
        if (req.method === "GET" && path === "/connections")
          return Response.json({ enabled: true, ...(await conns.list()) }, { headers: { "Cache-Control": "no-store", ...cors(req) } });
        if (req.method === "GET" && path === "/connections/status")
          return Response.json(await conns.status(), { headers: { "Cache-Control": "no-store", ...cors(req) } });
        if (req.method === "POST" && path === "/connections/openvpn") {
          const b: any = await req.json();
          return Response.json(await conns.addOpenvpn({
            name: String(b.name || ""), ovpn: String(b.ovpn || ""), creds: b.creds ? String(b.creds) : "",
            subnets: Array.isArray(b.subnets) ? b.subnets.map(String) : [], hosts: Array.isArray(b.hosts) ? b.hosts : [],
          }), { headers: cors(req) });
        }
        if (req.method === "POST" && path === "/connections/tailscale") {
          const b: any = await req.json().catch(() => ({}));
          return Response.json(await conns.addTailscale({ name: String(b.name || "") }), { headers: cors(req) });
        }
        const m = /^\/connections\/([A-Za-z0-9_]+)(\/enable)?$/.exec(path);
        if (m) {
          const id = m[1];
          if (req.method === "DELETE") return Response.json(await conns.remove(id), { headers: cors(req) });
          if (req.method === "POST" && m[2]) {
            const b: any = await req.json().catch(() => ({}));
            return Response.json(await conns.setEnabled(id, !!b.on), { headers: cors(req) });
          }
        }
        return new Response("Not Found", { status: 404 });
      } catch (e: any) {
        return new Response(String(e?.message || e), { status: 400 });
      }
    }
    // #endregion

    return new Response("Not Found", { status: 404 });
  },
  error(err) { console.error("server error", err); return new Response("Internal error", { status: 500 }); },
});

// prune dead SSE controllers periodically (enqueue throws on closed ones)
setInterval(() => {
  const enc = new TextEncoder();
  for (const c of [...sseClients]) { try { c.enqueue(enc.encode(": ping\n\n")); } catch { sseClients.delete(c); } }
}, 25000);

// #region stale tab reaper
// Close terminal tabs nobody has touched in a week. Every tab keeps a Claude process alive, and on
// 2026-09-14 eighteen of them held ~5 GB of RAM + swap on this 4 GB box and took it offline.
// "Touched" is the later of session_activity (client input) and window_activity (pane output): an
// idle Claude prompt prints nothing, while a working one keeps redrawing its spinner. Attached tabs
// are left alone. Closing is the same kill-session as the tab bar's close button, so the transcript
// stays on disk and the conversation can still be reopened from history.
const TAB_MAX_IDLE_S = 7 * 24 * 3600;
async function reapStaleTabs(maxIdleS = TAB_MAX_IDLE_S) {
  let out = "";
  try { out = await runTmux(["list-windows", "-a", "-F", "#{session_name}\t#{session_activity}\t#{window_activity}\t#{session_attached}"]); }
  catch { return; }
  const lastTouched = new Map<string, number>();
  const attached = new Set<string>();
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [name, sAct, wAct, att] = line.split("\t");
    lastTouched.set(name, Math.max(lastTouched.get(name) ?? 0, parseInt(sAct, 10) || 0, parseInt(wAct, 10) || 0));
    if (att !== "0") attached.add(name);
  }
  const now = Math.floor(Date.now() / 1000);
  for (const [name, t] of lastTouched) {
    if (!t || attached.has(name) || now - t < maxIdleS) continue;
    await runTmux(["kill-session", "-t", `=${name}`]); // '=' is an exact match; bare "1" would also hit "10"
    console.log(`[tabs] closed ${name}: idle ${((now - t) / 86400).toFixed(1)} days`);
  }
}
setTimeout(() => void reapStaleTabs(), 60_000);
setInterval(() => void reapStaleTabs(), 60 * 60_000);
// #endregion

// Auto-resume /app turns that the shared subscription limit cut off: re-arm any persisted intents
// (they survive a restart) and re-run each at its window reset. Non-fatal — a failure here must
// never stop the server from serving.
try {
  initSubscriptionResume({ file: join(STATE_DIR, "claude-app-subscription-resume.json"), port: PORT, owner: OWNER });
} catch (e) { console.error("subscription-resume init failed", e); }

// A restart no longer waits for every chat to go idle: on SIGTERM the chats it cuts off are written
// down, and on start each is sent a turn to pick its work back up (restart-wake.ts).
try {
  installRestartWake({
    file: join(STATE_DIR, "claude-app-restart-wake.json"), port: PORT, owner: OWNER,
    // An /app chat's title, from its transcript wherever its project folder is.
    titleFor: async (id) => {
      const root = join(process.env.HOME || "/home/filip", ".claude", "projects");
      for (const d of readdirSync(root)) { const tp = join(root, d, `${id}.jsonl`); if (existsSync(tp)) return lastAiTitle(tp); }
      return null;
    },
  });
} catch (e) { console.error("restart-wake init failed", e); }

console.log(`claude-terminal listening on http://${server.hostname}:${server.port} (owner=${OWNER}, db=${DB_PATH})`);
