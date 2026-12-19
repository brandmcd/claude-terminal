import { expect, test } from "bun:test";
import { equivalentModel, isRateLimit, watchFallback } from "../provider-fallback";
import type { AppEvent } from "../app-runner";

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function fake() {
  let listener: (e: AppEvent) => void = () => {};
  return { onEvent(fn: typeof listener) { listener = fn; return () => {}; }, emit(e: AppEvent) { listener(e); } };
}
test("capability tiers map both providers, including aliases and pinned models", () => {
  for (const [claude, codex] of [["fable", "gpt-6-astra"], ["opus", "gpt-6.1-sol"], ["sonnet", "gpt-6.1-terra"], ["haiku", "gpt-6-luna"]]) {
    expect(equivalentModel(claude)).toBe(codex);
    expect(equivalentModel(codex)).toBe(claude);
  }
  expect(equivalentModel("default")).toBe("gpt-6.1-sol");
  expect(equivalentModel("claude-opus-4-8")).toBe("gpt-6.1-sol");
  expect(equivalentModel("codex:gpt-6-astra")).toBe("fable");
});
test("recognizes terminal provider limit variants without matching unrelated errors", () => {
  for (const message of ["You've hit your 5-hour limit · resets 8:30pm", "You've hit your usage limit", "HTTP 429", "rate_limit_exceeded", "quota exhausted"]) expect(isRateLimit(message)).toBe(true);
  expect(isRateLimit("Connection lost mid-response")).toBe(false);
});
test("waits for completion and switches only once despite repeated terminal events", async () => {
  const c = fake(); let calls = 0;
  watchFallback(c, async () => { calls++; });
  c.emit({ t: "user", text: "Do work" });
  c.emit({ t: "error", message: "usage limit exceeded" });
  await tick(); expect(calls).toBe(0);
  c.emit({ t: "busy", busy: false }); c.emit({ t: "closed" });
  await tick(); expect(calls).toBe(1);
});
test("an exhausted fallback cannot bounce back; a later user turn may switch", async () => {
  const c = fake(); let calls = 0;
  watchFallback(c, async () => { calls++; }, true);
  for (const text of ["automatic continuation", "new user request"]) {
    c.emit({ t: "user", text });
    c.emit({ t: "status", phase: "limited", since: Date.now() });
    c.emit({ t: "busy", busy: false });
    await tick();
  }
  expect(calls).toBe(1);
});
test("a successful retry and ordinary failures do not switch", async () => {
  const c = fake(); let calls = 0;
  watchFallback(c, async () => { calls++; });
  c.emit({ t: "error", message: "HTTP 429, retrying" });
  c.emit({ t: "result", subtype: "success", sessionId: "test", costUsd: 0 });
  c.emit({ t: "busy", busy: false });
  c.emit({ t: "user", text: "next" });
  c.emit({ t: "error", message: "Connection lost" });
  c.emit({ t: "busy", busy: false });
  await tick(); expect(calls).toBe(0);
});
