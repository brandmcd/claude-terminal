import { test, expect } from "bun:test";
import { summarizeHandoff } from "./handoff-summary";
import type { AppEvent } from "./app-runner";

const run = (events: AppEvent[]) => summarizeHandoff("source-123", events);
const act: AppEvent = { t: "tool_use", id: "p", name: "mcp__pilot__act", input: { actions: [["type", "private-input"]] } };

test("long transfer retains the goal, latest correction and error", () => {
  const events: AppEvent[] = [{ t: "user", text: "original goal" }];
  for (let i = 0; i < 80; i++) events.push({ t: "text", text: "x".repeat(6000) });
  const { context } = run([...events, { t: "user", text: "recent correction" },
    { t: "tool_use", name: "Read", input: {}, id: "b" },
    { t: "tool_result", content: "missing file", isError: true, id: "b" }]);
  expect(context.length).toBeLessThan(70000);
  for (const token of ["original goal", "recent correction", "missing file", '"outcome":"error"', "The original chat remains available as source-123."]) expect(context).toContain(token);
});
test("takeover survives two switches even when MCP reports success", () => {
  const first = run([act, { t: "tool_result", id: "p", isError: false, content: { content: [
    { type: "image", data: "private-screen".repeat(40000) },
    { type: "text", text: "Brandon is using the laptop; stopped at action 2 of 3" }] } }]);
  for (const h of [first, run(first.history)]) {
    expect(JSON.stringify(h)).not.toContain("private-");
    expect(h.context).toContain('"paused":true');
    expect(h.notice).toContain("Pilot paused");
  }
});
test("uncertain click remains visible after a look", () => {
  const h = run([act, { t: "tool_use", name: "pilot.look", id: "l", input: {} },
    { t: "tool_result", id: "l", content: "screen", isError: false }]);
  expect(h.context).toContain('"lastAction":{"tool":"mcp__pilot__act","outcome":"no result recorded"');
  expect(h.context).toContain("fresh look");
});
test("stop and shell commands survive a second switch without typed input", () => {
  const first = run([{ ...act, name: "Bash", input: { command: "~/.local/bin/laptop type private-input" } }, { t: "user", text: "Stop Pilot" }]);
  const second = run(first.history);
  expect(second.context).toContain('"paused":true');
  expect(JSON.stringify(first)).not.toContain("private-input");
});
test("preserves responses as inert history and skips email cards", () => {
  const ask: AppEvent = { t: "ask", askId: "a", question: "Which output?", options: [] };
  const h = run([ask, { t: "ask_done", askId: "a", answer: "PDF" },
    { ...ask, askId: "b", email: {} as any }, { t: "ask_done", askId: "b", answer: "secret draft" }]);
  expect(run(h.history).context).toContain("PDF");
  expect(JSON.stringify(h)).not.toContain("secret draft");
  expect(h.history.some(e => e.t === "ask")).toBeFalse();
});
test("an older failed check survives noisy output without claiming it is still failing", () => {
  const events: AppEvent[] = [
    { t: "tool_use", name: "Read", id: "check", input: {} },
    { t: "tool_result", id: "check", content: "file unavailable", isError: true },
  ];
  for (let i = 0; i < 15; i++) events.push({ t: "text", text: "y".repeat(6000) });
  expect(run(events).context).toContain("file unavailable");
});
test("Gemini gets an explicit Pilot capability boundary", () => {
  const h = summarizeHandoff("source-123", [act], "gemini-helium");
  expect(h.context).toContain("no Pilot connection");
  expect(h.notice).toContain("unavailable in Gemini");
});
