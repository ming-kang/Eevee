import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ConversationWatch } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { DEFAULT_PROJECT_LIMITS, openProject, type ProjectHandle } from "@eevee/core";
import {
  agentStateOf,
  ConversationPatchEventSchema,
  type ConversationViewPayload,
  ConversationViewPayloadSchema,
  inboxStateOf,
  liveStateOf,
  selectQueuedInputs,
  UsageStateSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { lastMessage, MODEL_ID, TEST_PROJECT_ID, waitFor } from "./helpers.ts";

function lastUserText(context: Parameters<typeof lastMessage>[0]): string {
  const message = context.messages.findLast((item) => item.role === "user");
  return message?.role === "user" ? contentText(message.content) : "";
}

async function wireView(project: ProjectHandle): Promise<ConversationViewPayload> {
  const watch = await project.agents.watch({ kind: "router" });
  try {
    return JSON.parse(JSON.stringify(watch.value)) as ConversationViewPayload;
  } finally {
    await watch.stop();
  }
}

function assertViewContract(view: ConversationViewPayload, label: string): void {
  const result = validateWithSchema(ConversationViewPayloadSchema, view);
  assert.ok(
    result.ok,
    `${label}: view rejected: ${JSON.stringify(result.ok ? [] : result.errors)}`,
  );
  if (view.docs["pi.usage"] !== undefined) {
    const usage = validateWithSchema(UsageStateSchema, view.docs["pi.usage"]);
    assert.ok(usage.ok, `${label}: pi.usage rejected: ${JSON.stringify(usage)}`);
  }
  const live = liveStateOf(view);
  if (live?.run !== undefined) {
    assert.equal(typeof live.run.taskId, "number", `${label}: pi.live.run.taskId`);
    assert.ok(Array.isArray(live.run.inputs), `${label}: pi.live.run.inputs`);
  }
  assert.ok(inboxStateOf(view).items.length >= 0);
}

test("Harness conversation views and patches satisfy the protocol schemas clients parse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-conversation-contract-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseHold: (() => void) | undefined;
  const brain: FauxResponseFactory = async (context) => {
    const last = lastMessage(context);
    const text = lastUserText(context);
    if (last?.role === "user" && text.includes("contract-hold")) {
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      return fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && text.includes("contract-fail")) {
      return fauxAssistantMessage("upstream 500", {
        stopReason: "error",
        errorMessage: "upstream 500",
      });
    }
    return fauxAssistantMessage("contract-done");
  };
  faux.setResponses(Array.from({ length: 20 }, () => brain));

  let project: ProjectHandle | undefined;
  let patchWatch: ConversationWatch | undefined;
  const patches: unknown[] = [];
  try {
    const config = {
      title: "contract",
      workDir: dir,
      workspaces: [{ key: "ws-one", path: dir, binding: 1 }] as const,
      modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
      limits: DEFAULT_PROJECT_LIMITS,
      toolPolicy: { router: { ls: true } },
    };
    project = await openProject(new MemoryStorage(), {
      projectId: TEST_PROJECT_ID,
      config: { current: () => config, subscribe: () => () => {} },
      models: () => models,
      settings: { retry: { enabled: false } },
      contextDirs: { globalDir: join(dir, "no-global") },
    });
    const opened = project;

    patchWatch = await opened.agents.watch({ kind: "router" });
    patchWatch.start(async (call) => {
      if (call.kind === "value") {
        patches.push(JSON.parse(JSON.stringify({ ops: call.ops, retired: call.retired })));
      }
    });

    await opened.router.send("contract-hold");
    await waitFor(() => releaseHold !== undefined, "router generation held");
    await opened.router.send("contract-steer");

    const busy = await wireView(opened);
    assertViewContract(busy, "busy");
    assert.notEqual(liveStateOf(busy)?.run, undefined);
    assert.equal(selectQueuedInputs(inboxStateOf(busy)).length, 1);
    assert.equal(agentStateOf(busy).model?.modelId, MODEL_ID);

    releaseHold?.();
    await waitFor(
      async () => (await opened.snapshot()).router.activity === "idle",
      "router idle after tool call",
    );

    const settled = await wireView(opened);
    assertViewContract(settled, "settled");
    const toolResultEntry = settled.entries.find(
      (entry) => entry.model?.[0]?.role === "toolResult",
    );
    assert.ok(toolResultEntry, "settled view carries the tool result entry");
    const toolResultMessage = toolResultEntry.model?.[0];
    assert.ok(toolResultMessage?.role === "toolResult");
    assert.equal(
      toolResultMessage.isError,
      false,
      "router ls tool call should succeed with tools.router.ls enabled",
    );
    assert.equal(liveStateOf(settled)?.run, undefined);
    assert.notEqual(settled.docs["pi.usage"], undefined);

    await opened.router.send("contract-fail");
    await waitFor(
      async () => (await opened.snapshot()).router.activity === "failed",
      "router failed",
    );

    const failed = await wireView(opened);
    assertViewContract(failed, "failed");
    assert.equal(liveStateOf(failed)?.runFailure?.reason, "model_error");

    assert.ok(patches.length > 0, "watch delivered patches");
    for (const [index, patch] of patches.entries()) {
      const result = validateWithSchema(ConversationPatchEventSchema, patch);
      assert.ok(result.ok, `patch ${index} rejected: ${JSON.stringify(patch)}`);
    }
  } finally {
    releaseHold?.();
    await patchWatch?.stop().catch(() => undefined);
    await project?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
