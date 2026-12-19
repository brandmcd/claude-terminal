import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";

// These are relative shares of locally recorded usage, just like the Claude bars.
// OpenAI reports account-wide utilization, not a per-person quota breakdown.
export function codexWindowShares(db: Database | null, resetsAt: string | null, seconds: number, weight: (model: string) => number, guestLog?: string): Record<string, number> | null {
  const end = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!db || !Number.isFinite(end) || !(seconds > 0)) return null;
  const since = new Date(end - seconds * 1000).toISOString().slice(0, 16);
  const until = new Date(end).toISOString().slice(0, 16);
  try {
    const rows = db.query(`SELECT user, model, SUM(output) AS output FROM model_usage
      WHERE minute_utc >= ? AND minute_utc < ?
        AND (model LIKE 'gpt-%' OR model LIKE 'codex-%' OR model LIKE 'codex:%')
      GROUP BY user, model`).all(since, until) as { user: string; model: string; output: number }[];
    const shares: Record<string, number> = {};
    for (const row of rows) shares[row.user] = (shares[row.user] || 0) + row.output * weight(row.model);
    // The gateway logs guest calls separately. Prefer DB accounts when present,
    // so importing gateway records into the collector later cannot double count them.
    const collected = new Set(Object.keys(shares));
    if (guestLog) try {
      for (const line of readFileSync(guestLog, "utf8").split("\n")) {
        let row: any;
        try { row = JSON.parse(line); } catch { continue; }
        if (typeof row.guest !== "string" || typeof row.model !== "string" || collected.has(row.guest)) continue;
        if (!Number.isFinite(row.ts) || row.ts < end - seconds * 1000 || row.ts >= end) continue;
        if (!Number.isFinite(row.output) || row.output < 0) continue;
        shares[row.guest] = (shares[row.guest] || 0) + row.output * weight(row.model);
      }
    } catch { /* A box with no guest gateway has only database accounts. */ }
    for (const user of Object.keys(shares)) shares[user] = Math.round(shares[user]);
    return shares;
  } catch { return null; }
}
