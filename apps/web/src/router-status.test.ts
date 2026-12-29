import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveState } from "@eevee/protocol";
import {
  composerWorkControls,
  routerHeaderStatus,
  shouldHoldPresence,
  staticStatusLabel,
} from "./router-status.ts";

type PartialContent = {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, never>;
};

function liveWith(overrides: Record<string, unknown> = {}): LiveState {
  return {
    run: { taskId: 1 },
    ...overrides,
  } as unknown as LiveState;
}

const backgroundCompaction = {
  taskId: 11,
  trigger: "threshold",
  blocking: false,
  attempt: 1,
};
const manualCompaction = {
  taskId: 12,
  trigger: "manual",
  blocking: false,
  attempt: 1,
};
const blockingCompaction = {
  taskId: 13,
  trigger: "overflow",
  blocking: true,
  attempt: 1,
};

test("header status names idle, waiting, thinking, generating and tool phases without hiding run truth", () => {
  const idle = routerHeaderStatus({ live: liveWith({ run: undefined }), running: false });
  assert.deepEqual(idle, {
    kind: "idle",
    label: undefined,
    detail: undefined,
    stoppable: false,
    stopping: false,
    retry: undefined,
  });

  assert.deepEqual(routerHeaderStatus({ live: liveWith() }), {
    kind: "waiting",
    label: "Waiting for model",
    detail: undefined,
    stoppable: true,
    stopping: false,
    retry: undefined,
  });

  const thinking = liveWith({
    generation: {
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "plan" }] as PartialContent[],
      },
    },
  });
  assert.equal(routerHeaderStatus({ live: thinking }).kind, "thinking");
  assert.equal(routerHeaderStatus({ live: thinking }).label, "Thinking…");

  const generating = liveWith({
    generation: {
      message: { role: "assistant", content: [{ type: "text", text: "Hi" }] as PartialContent[] },
    },
  });
  assert.equal(routerHeaderStatus({ live: generating }).kind, "generating");
  assert.equal(routerHeaderStatus({ live: generating }).label, "Generating");

  const tools = liveWith({
    tools: [{ toolCallId: "a", name: "bash", status: "running" }],
  });
  assert.equal(routerHeaderStatus({ live: tools }).kind, "tools");
  assert.equal(routerHeaderStatus({ live: tools }).label, "Running shell command");
});

test("manual compaction with no live.run is visible, stoppable and does not lock project identity away from status", () => {
  const live = liveWith({ run: undefined, compactions: [manualCompaction] });
  const status = routerHeaderStatus({ live, running: false });
  assert.equal(status.kind, "compacting");
  assert.equal(status.label, "Compacting");
  assert.equal(status.stoppable, true);

  const blocking = routerHeaderStatus({
    live: liveWith({
      partial: true,
      generation: { message: { role: "assistant", content: [{ type: "text", text: "draft" }] } },
      compactions: [blockingCompaction],
    }),
    running: true,
  });
  assert.equal(blocking.kind, "compacting");
  assert.equal(blocking.label, "Compacting");
  assert.equal(blocking.stoppable, true);
});

test("parallel compaction distinguishes foreground work, manual summary and non-blocking background summary", () => {
  const generating = {
    message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
  };
  const withManual = routerHeaderStatus({
    live: liveWith({ generation: generating, compactions: [manualCompaction] }),
  });
  assert.equal(withManual.label, "Generating");
  assert.equal(withManual.detail, "Compacting");
  assert.equal(withManual.stoppable, true);

  const withBackground = routerHeaderStatus({
    live: liveWith({ generation: generating, compactions: [backgroundCompaction] }),
  });
  assert.equal(withBackground.label, "Generating");
  assert.equal(withBackground.detail, "Compacting in background");
  assert.equal(withBackground.stoppable, true);

  const backgroundOnly = routerHeaderStatus({
    live: liveWith({ run: undefined, compactions: [backgroundCompaction] }),
    running: false,
  });
  assert.equal(backgroundOnly.kind, "background-compacting");
  assert.equal(backgroundOnly.label, "Compacting in background");
  assert.equal(backgroundOnly.stoppable, false);
});

test("stopping and retry states report honestly and never delay stoppability behind label smoothing", () => {
  const backoff = { from: 100, at: 2000, error: "429 rate limit" };
  const retry = routerHeaderStatus({
    live: liveWith({ generation: { retry: backoff, attempt: 2 } }),
  });
  assert.equal(retry.kind, "retry");
  assert.deepEqual(retry.retry, { at: 2000, attempt: 2, error: "429 rate limit" });
  assert.equal(retry.stoppable, true);

  const compactionRetry = routerHeaderStatus({
    live: liveWith({
      run: undefined,
      compactions: [{ ...manualCompaction, attempt: 3, retry: backoff }],
    }),
  });
  assert.equal(compactionRetry.kind, "retry");
  assert.deepEqual(compactionRetry.retry, { at: 2000, attempt: 3, error: "429 rate limit" });

  const stopping = routerHeaderStatus({
    live: liveWith({ generation: { retry: backoff } }),
    stopping: true,
  });
  assert.equal(stopping.kind, "stopping");
  assert.equal(stopping.label, "Stopping…");
  assert.equal(stopping.retry, undefined);
  assert.equal(stopping.stoppable, true);
});

test("only ordinary foreground phase changes wait for smoothing; compaction, stop, idle and retry switches are immediate", () => {
  assert.equal(shouldHoldPresence("Thinking…", "Generating"), true);
  assert.equal(shouldHoldPresence("Waiting for model", "Running tools"), true);
  assert.equal(shouldHoldPresence(undefined, "Compacting"), false);
  assert.equal(shouldHoldPresence(undefined, "Generating"), false);
  assert.equal(shouldHoldPresence("Compacting", undefined), false);
  assert.equal(shouldHoldPresence("Compacting", "Generating"), false);
  assert.equal(shouldHoldPresence("Generating", "Compacting"), false);
  assert.equal(shouldHoldPresence("Generating", "Stopping…"), false);
  assert.equal(shouldHoldPresence("Generating", undefined), false);
});

test("composer primary slot stops only with an empty draft and puts draft stop in the header instead of bottom clutter", () => {
  assert.deepEqual(
    composerWorkControls({ stoppable: true, stopping: false, sendBusy: false, hasContent: false }),
    { primary: "stop", stopDisabled: false },
  );
  assert.deepEqual(
    composerWorkControls({ stoppable: true, stopping: false, sendBusy: false, hasContent: true }),
    { primary: "send", stopDisabled: false },
  );
  assert.deepEqual(
    composerWorkControls({ stoppable: false, stopping: false, sendBusy: false, hasContent: false }),
    { primary: "send", stopDisabled: false },
  );
  assert.deepEqual(
    composerWorkControls({ stoppable: true, stopping: true, sendBusy: false, hasContent: true }),
    { primary: "send", stopDisabled: true },
  );
  assert.deepEqual(
    composerWorkControls({ stoppable: true, stopping: false, sendBusy: true, hasContent: true }),
    { primary: "send", stopDisabled: true },
  );
});

test("staticStatusLabel provides timer-free retry text for collapsed chat button", () => {
  const retry = routerHeaderStatus({
    live: {
      generation: { retry: { at: Date.now() + 5000, error: "rate_limit" } },
      compactions: [],
    } as unknown as LiveState,
  });
  assert.ok(retry.retry);
  assert.ok(staticStatusLabel(retry));
  assert.equal(staticStatusLabel(routerHeaderStatus({})), undefined);
  assert.equal(
    staticStatusLabel(
      routerHeaderStatus({
        live: { compactions: [{ trigger: "manual", blocking: false }] } as unknown as LiveState,
      }),
    ),
    "Compacting",
  );
});
