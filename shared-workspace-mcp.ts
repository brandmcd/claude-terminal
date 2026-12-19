// shared-workspace-mcp.ts
// Chats connect to one long-running workspace-mcp per Google account instead of each starting its
// own two stdio copies. Each copy held about 110 MB, and ten open chats filled this 7.7 GB box
// (2026-12-01 and 2026-12-03).
//
// STATE_DIR/claude-app-mcp-shared.json maps a stored server name to the port of its shared
// streamable-HTTP instance, e.g. {"google-personal": 8011}. systemd runs each instance as
// ct-workspace-mcp@<name>.service (deploy/ct-workspace-mcp@.service, bin/workspace-mcp-shared) from
// the same stored config. The stored config is not changed, so the Connections page, paste-back
// sign-in and the email-sender list keep reading the stdio entry. Only the copy a chat connects with
// is rewritten, and only while the shared instance answers; otherwise the chat starts its own copy.
// Guest sidecars have no registry file, so their servers are left alone.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const sharedRegistryFile = (mcpFile: string) => join(dirname(mcpFile), "claude-app-mcp-shared.json");

function readRegistry(mcpFile?: string): Record<string, unknown> {
  if (!mcpFile) return {};
  const file = sharedRegistryFile(mcpFile);
  if (!existsSync(file)) return {};
  try {
    const reg = JSON.parse(readFileSync(file, "utf8"));
    return reg && typeof reg === "object" && !Array.isArray(reg) ? reg : {};
  } catch { return {}; }
}

// Any HTTP response counts as up (a bare GET on /mcp answers 400). Cached briefly so a burst of
// chat starts costs one request per port.
const upCache = new Map<number, { ok: boolean; at: number }>();
async function isUp(port: number): Promise<boolean> {
  const hit = upCache.get(port);
  if (hit && Date.now() - hit.at < 15_000) return hit.ok;
  let ok = false;
  try { await fetch(`http://127.0.0.1:${port}/mcp`, { signal: AbortSignal.timeout(500) }); ok = true; } catch {}
  upCache.set(port, { ok, at: Date.now() });
  return ok;
}

export async function viaSharedWorkspace<T extends Record<string, any>>(stored: T, mcpFile?: string): Promise<T> {
  const out: Record<string, any> = { ...stored };
  for (const [name, port] of Object.entries(readRegistry(mcpFile))) {
    const cfg = out[name];
    if (!cfg || (cfg.type && cfg.type !== "stdio") || !Array.isArray(cfg.args) || !cfg.args.includes("workspace-mcp")) continue;
    if (typeof port !== "number" || !Number.isInteger(port) || !(await isUp(port))) continue;
    out[name] = { type: "http", url: `http://127.0.0.1:${port}/mcp`, ...(cfg.timeout ? { timeout: cfg.timeout } : {}) };
  }
  return out as T;
}
