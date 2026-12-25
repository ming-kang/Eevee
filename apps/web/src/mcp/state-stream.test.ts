import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import type { McpStateResponse } from "@eevee/protocol";
import { keepStreaming } from "../api.ts";
import { selectMcpState } from "./state-stream-core.ts";

const state = (status: string, toolCount = 0): McpStateResponse => ({
  servers: {},
  status: [
    {
      name: "demo",
      status: status as McpStateResponse["status"][number]["status"],
      enabled: true,
      toolCount,
    },
  ],
});

test("selectMcpState prefers pushed stream state and falls back to the query snapshot", () => {
  const queried = state("connecting");
  const pushed = state("connected", 2);
  assert.equal(selectMcpState(undefined, undefined), undefined);
  assert.equal(selectMcpState(queried, undefined), queried);
  assert.equal(selectMcpState(queried, pushed), pushed);
});

test("pushed stream updates refresh displayed state without interval polling", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const queued: McpStateResponse[] = [];
  const wakes: Array<() => void> = [];
  let polled = 0;

  const connect = async function* (signal: AbortSignal) {
    while (!signal.aborted) {
      const next = queued.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        wakes.push(resolve);
      });
    }
  };

  const getState = () => {
    polled += 1;
    return state("connecting");
  };
  let displayed = selectMcpState(getState(), undefined);
  const stop = keepStreaming(
    async ({ signal }) => {
      for await (const next of connect(signal)) {
        if (signal.aborted) return "done";
        displayed = selectMcpState(undefined, next);
      }
      return "done";
    },
    () => {},
  );
  t.after(stop);

  const push = (next: McpStateResponse) => {
    queued.push(next);
    for (const wake of wakes.splice(0)) wake();
  };

  push(state("connected", 4));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(displayed?.status[0]?.status, "connected");
  assert.equal(displayed?.status[0]?.toolCount, 4);

  t.mock.timers.tick(10_000);
  assert.equal(polled, 1);

  const source = readFileSync(new URL("./workspace.tsx", import.meta.url), "utf8");
  assert.equal(source.includes("setInterval"), false);
  assert.equal(source.includes("CONNECTING_REFRESH_MS"), false);
  assert.ok(source.includes("globalMcp.streamState"));
  assert.ok(source.includes("useStream(connect, receive)"));
});
