import type { AppEvent } from "./app-runner";

// Capability tiers are approximate. Codex lists Astra as frontier, Sol as its default workhorse,
// Terra as a lighter balanced model and Luna as fast, so Fable, Opus, Sonnet and Haiku map in that order.
export function equivalentModel(model: string): string {
  if (/^(codex:)?(?:gpt-|codex-)/i.test(model)) {
    if (/astra/i.test(model)) return "fable";
    if (/luna/i.test(model)) return "haiku";
    if (/terra/i.test(model)) return "sonnet";
    return "opus";
  }
  if (/fable/i.test(model)) return "gpt-6-astra";
  if (/haiku/i.test(model)) return "gpt-6-luna";
  if (/sonnet/i.test(model)) return "gpt-6.1-terra";
  return "gpt-6.1-sol";
}
export function isRateLimit(message: string): boolean {
  return /\b429\b|rate[ _-]?limit|usage[ _-]?limit|quota[ _-]?(?:exceeded|exhausted)|hit your (?:session|usage|\d+[- ]hour|weekly) limit|exceeded.*usage limit/i.test(message);
}

type Watched = { onEvent(fn: (e: AppEvent) => void): () => void };
const watched = new WeakSet<Watched>();
// Wait for the failed turn to finish before transferring. One transfer per user turn;
// the retry cannot immediately transfer back if both subscriptions are exhausted.
export function watchFallback(conv: Watched, transfer: () => Promise<void>, retry = false) {
  if (watched.has(conv)) return;
  watched.add(conv);
  let limited = false, running = false, skipFirstUser = retry, allowed = !retry;
  conv.onEvent(e => {
    if (e.t === "user") {
      if (skipFirstUser) skipFirstUser = false;
      else allowed = true;
      limited = false;
    }
    if (e.t === "status" && e.phase === "limited") limited = true;
    if (e.t === "error" && isRateLimit(e.message)) limited = true;
    if (e.t === "notice" && isRateLimit(e.text)) limited = true;
    if (e.t === "result" && e.subtype === "success") limited = false;
    if (!limited || !allowed || running) return;
    if (!(e.t === "status" && e.phase === "idle") && !(e.t === "busy" && !e.busy) && e.t !== "result" && e.t !== "closed") return;
    limited = false; allowed = false; running = true;
    // Let result processing and any reset timer registration finish first.
    void Promise.resolve().then(transfer).catch(() => {}).finally(() => { running = false; });
  });
}
