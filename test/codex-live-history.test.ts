import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreate, discard, wakeSnapshot } from "../app-runner";
import { CodexConversation } from "../codex-runner";
import { appRoutes, type AppCtx } from "../app-server";

test("reopening a busy Codex chat returns its persisted partial reply and live cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-history-"));
  const previous = process.env.CODEX_APP_STATE_DIR;
  process.env.CODEX_APP_STATE_DIR = dir;
  const id = "codex-" + crypto.randomUUID();
  try {
    const chat = getOrCreate(id, { cwd: dir } as any);
    if (!(chat instanceof CodexConversation)) throw new Error("expected Codex");
    (chat as any).emit({ t: "user", text: "hello" });
    chat.setPhase("writing");
    (chat as any).emit({ t: "text_delta", bid: "a", text: "in " });
    (chat as any).emit({ t: "text_delta", bid: "a", text: "progress" });
    const path = "/app/api/conversation/" + id;
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: dir, mcpFile: join(dir, "mcp.json") } as unknown as AppCtx;
    const r = await appRoutes(new Request("http://local" + path), path, ctx);
    const d = await r!.json();
    expect(d.error).toBeUndefined();
    expect(r!.status).toBe(200);
    expect(d.events).toEqual([{ t: "user", text: "hello" }, { t: "text", bid: "a", text: "in progress" }]);
    expect(d.busy).toBe(true);
    expect(d.seq).toBe(chat.seq);
    expect(wakeSnapshot().find(x => x.convId === id)).toMatchObject({ interrupted: true, holds: false, work: [] });
  } finally {
    discard(id);
    if (previous === undefined) delete process.env.CODEX_APP_STATE_DIR;
    else process.env.CODEX_APP_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
