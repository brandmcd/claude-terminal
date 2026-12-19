export class LiveSnapshotUnavailable extends Error {}

// A full transcript can take minutes on a phone. Time out inactivity, including
// waiting for headers, and cancel the underlying request if it stalls.
export async function fetchConversation(url: string, idleMs = 30_000) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer = setTimeout(abort, idleMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      if (response.status === 400 && (await response.json().catch(() => null))?.error?.includes("live.openBlocks")) {
        throw new LiveSnapshotUnavailable();
      }
      controller.abort();
      throw new Error(`HTTP ${response.status}`);
    }
    const data = response.body && typeof TransformStream !== "undefined"
      ? await new Response(response.body.pipeThrough(new TransformStream({
          transform(chunk, output) {
            clearTimeout(timer);
            timer = setTimeout(abort, idleMs);
            output.enqueue(chunk);
          },
        }))).json()
      : await response.json();
    if (!Array.isArray(data?.events)) throw new Error("Missing conversation events");
    return data;
  } finally {
    clearTimeout(timer);
  }
}
