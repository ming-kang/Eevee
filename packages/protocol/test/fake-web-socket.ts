import type { TestContext } from "node:test";

export function serveFrames(t: TestContext, framesFor: (url: string) => readonly unknown[]) {
  const opened: string[] = [];
  let open = 0;
  class FakeWebSocket {
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { wasClean: boolean }) => void;
    #done = false;

    constructor(url: string) {
      opened.push(url);
      open += 1;
      queueMicrotask(() => {
        for (const frame of framesFor(url)) this.onmessage?.({ data: JSON.stringify(frame) });
      });
    }

    close() {
      if (this.#done) return;
      this.#done = true;
      open -= 1;
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  return { opened, openCount: () => open };
}
