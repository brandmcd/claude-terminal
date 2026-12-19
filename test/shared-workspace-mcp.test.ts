import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { viaSharedWorkspace } from "../shared-workspace-mcp.ts";

const stdio = (args: string[]) => ({ type: "stdio", command: "uvx", args, env: { USER_GOOGLE_EMAIL: "a@example.com" } });

function setup(registry: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), "wmcp-"));
  writeFileSync(join(dir, "claude-app-mcp-shared.json"), JSON.stringify(registry));
  return join(dir, "claude-app-mcp.json");
}

test("a registered workspace-mcp entry connects to its running shared instance", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("", { status: 400 }) });
  try {
    const file = setup({ google: server.port });
    const stored = { google: stdio(["workspace-mcp", "--single-user"]), other: stdio(["other-mcp"]) };
    const out = await viaSharedWorkspace(stored, file);
    expect(out.google).toEqual({ type: "http", url: `http://127.0.0.1:${server.port}/mcp` });
    expect(out.other).toBe(stored.other);
    expect(stored.google.type).toBe("stdio");
  } finally { server.stop(true); }
});

test("entries stay stdio when the shared instance is down or not registered", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const deadPort = probe.port; probe.stop(true);
  const stored = { google: stdio(["workspace-mcp"]) };
  expect(await viaSharedWorkspace(stored, setup({ google: deadPort }))).toEqual(stored);
  expect(await viaSharedWorkspace(stored, setup({}))).toEqual(stored);
  expect(await viaSharedWorkspace(stored, undefined)).toEqual(stored);
});
