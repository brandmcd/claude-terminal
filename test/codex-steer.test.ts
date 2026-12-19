import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexConversation } from "../codex-runner";

async function withChat(check: (chat: any, calls: any[]) => Promise<void>, failure?: string) {
  const dir = mkdtempSync(join(tmpdir(), "steer-"));
  const previous = process.env.CODEX_APP_STATE_DIR;
  process.env.CODEX_APP_STATE_DIR = dir;
  try {
    const chat: any = new CodexConversation("codex-" + crypto.randomUUID(), { cwd: dir } as any);
    chat.meta.threadId = "thread";
    chat.runtimeModel = chat.model;
    const calls: any[] = [];
    chat.client = { async request(method: string, params: any) {
      calls.push({ method, ...params });
      if (method === "turn/steer" && failure) throw new Error(failure);
      return { turn: { id: "turn-" + calls.length } };
    }};
    await check(chat, calls);
  } finally {
    if (previous === undefined) delete process.env.CODEX_APP_STATE_DIR;
    else process.env.CODEX_APP_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("follow-ups sent during startup and work steer in order before completion", () => withChat(async (chat, calls) => {
  let done = false;
  const first = chat.run("start").then(() => { done = true; });
  chat.send("pause", "a");
  await chat.queue;
  chat.setPhase("thinking");
  chat.send("change color", "b");
  await chat.queue;
  expect(done).toBe(false);
  expect(chat.phase).toBe("thinking");
  expect(calls.map(c => c.method)).toEqual(["turn/start", "turn/steer", "turn/steer"]);
  expect(calls.slice(1).map(c => [c.threadId, c.expectedTurnId, c.input[0].text]))
    .toEqual([["thread","turn-1","pause"],["thread","turn-1","change color"]]);
  expect(chat.log.filter((e: any) => e.t === "user").length).toBe(3);
  chat.finish();
  await first;
}));

test("a rejected steer starts once when the old turn ends", () => withChat(async (chat, calls) => {
  chat.send("start");
  await chat.queue;
  chat.send("follow-up");
  await Bun.sleep(1);
  expect(calls.length).toBe(2);
  chat.finish();
  await chat.queue;
  expect(calls.map(c => c.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
  expect(calls[2].input[0].text.startsWith("follow-up")).toBe(true);
  chat.finish();
}, "no active turn"));

test("a timed-out steer is never blindly duplicated", () => withChat(async (chat, calls) => {
  chat.send("start");
  chat.send("follow-up");
  await chat.queue;
  expect(calls.length).toBe(2);
  expect(chat.log.some((e: any) => e.t === "error")).toBe(true);
  chat.finish();
}, "Codex turn/steer timed out"));

test("stop followed by new input starts a fresh turn", () => withChat(async (chat, calls) => {
  chat.send("start");
  await chat.queue;
  await chat.interrupt();
  chat.send("new");
  chat.finish();
  await chat.queue;
  expect(calls.map(c => c.method)).toEqual(["turn/start","turn/interrupt","turn/start"]);
  chat.finish();
}));
