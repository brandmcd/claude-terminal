import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { codexWindowShares } from "../codex-usage-shares";

test("Codex shares separate accounts, weight models and exclude other providers and windows", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE model_usage(user TEXT, minute_utc TEXT, model TEXT, output INTEGER)");
    const insert = db.query("INSERT INTO model_usage VALUES(?,?,?,?)");
    for (const row of [
      ["brandon", "2026-11-11T12:00", "gpt-6.1-sol", 100],
      ["sam", "2026-11-11T13:00", "gpt-6-astra", 50],
      ["sam", "2026-11-11T14:00", "gpt-6.1-sol", 20],
      ["sam", "2026-11-11T14:00", "claude-opus-5", 999],
      ["brandon", "2026-11-11T10:59", "gpt-6.1-sol", 999],
      ["brandon", "2026-11-11T16:00", "gpt-6.1-sol", 999],
    ]) insert.run(...row as [string, string, string, number]);
    expect(codexWindowShares(db, "2026-11-11T16:00:00Z", 5 * 3600, model => model.includes("astra") ? 2 : 1)).toEqual({brandon:100, sam:120});
    expect(codexWindowShares(db, null, 18000, () => 1)).toBeNull();
    expect(codexWindowShares(db, "bad date", 18000, () => 1)).toBeNull();
  } finally { db.close(); }
});
test("missing collection data is unavailable, not a fabricated account split", () => {
  const db = new Database(":memory:");
  try { expect(codexWindowShares(db, "2026-11-11T16:00:00Z", 18000, () => 1)).toBeNull(); }
  finally { db.close(); }
});
test("Codex renders distinct colored accounts using the shared Claude legend", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const functions = html.slice(html.indexOf("function subSegments("), html.indexOf("function renderSubscription("));
  const result = runInNewContext(functions + '\nsubCell("Session", {utilization:40, by_user:{brandon:3,sam:1}}, 18000)', {
    DATA: {users:[{user:"brandon",name:"Brandon"},{user:"sam",name:"Sam"}]}, colorFor: (user: string) => user === "sam" ? "blue" : "red",
  });
  expect(result).toContain("Brandon 75%"); expect(result).toContain("Sam 25%");
  expect(result).toContain("background:blue"); expect(result).toContain("background:red");
  expect(html).toContain("by_user:w.win.by_user");
  expect(html).not.toContain("background:#398a7d !important");
});

test("gateway guest usage joins owner usage without duplicating collected accounts", () => {
  const dir = mkdtempSync("/tmp/codex-shares-");
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE model_usage(user TEXT, minute_utc TEXT, model TEXT, output INTEGER)");
    db.exec("INSERT INTO model_usage VALUES('brandon','2026-11-11T12:00','gpt-6.1-sol',100)");
    const path = dir + "/usage.jsonl", ts = Date.parse("2026-11-11T13:00Z");
    writeFileSync(path, [
      {ts, guest:"sam", model:"gpt-6.1-sol", output:50},
      {ts, guest:"brandon", model:"gpt-6.1-sol", output:100},
      {ts:ts-86400000, guest:"sam", model:"gpt-6.1-sol", output:999},
      {ts, guest:"bad", model:"gpt-6.1-sol", output:-1},
    ].map(row => JSON.stringify(row)).join("\n") + "\n{partial");
    expect(codexWindowShares(db, "2026-11-11T16:00Z", 18000, () => 1, path)).toEqual({brandon:100,sam:50});
  } finally { db.close(); rmSync(dir, {recursive:true,force:true}); }
});
