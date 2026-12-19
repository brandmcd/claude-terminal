import { expect, test } from "bun:test";
import { fetchConversation } from "../app/conversation-fetch";

test("a progressing conversation can outlast the idle timeout", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() {
    return new Response(new ReadableStream({
      async start(out) {
        for (const part of ['{"events":[', '{"t":"text",', '"text":"ok"}', ']}']) {
          out.enqueue(new TextEncoder().encode(part));
          await Bun.sleep(75);
        }
        out.close();
      },
    }));
  }});
  try {
    expect((await fetchConversation(server.url.href, 200)).events).toEqual([{ t: "text", text: "ok" }]);
  } finally { server.stop(true); }
});

test("stalled transfers and error pages cannot replace history with an empty chat", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    switch (new URL(req.url).pathname) {
      case "/stall": return new Response(new ReadableStream({ start(out) { out.enqueue(new TextEncoder().encode("{")); } }));
      case "/error": return Response.json({ error: "busy" }, { status: 503 });
      default: return Response.json({});
    }
  }});
  try {
    await expect(fetchConversation(server.url.href + "stall", 100)).rejects.toThrow();
    await expect(fetchConversation(server.url.href + "error")).rejects.toThrow("HTTP 503");
    await expect(fetchConversation(server.url.href)).rejects.toThrow("Missing conversation events");
  } finally { server.stop(true); }
});
