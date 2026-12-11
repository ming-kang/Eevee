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
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ConversationWatch } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { DEFAULT_PROJECT_LIMITS, openProject, type ProjectHandle } from "@eevee/core";
import {
  ConversationPatchEventSchema,
  type ConversationViewPayload,
  ConversationViewPayloadSchema,
  parseAgentDocPayload,
  parseConversationView,
  parseLiveDocPayload,
  parseSubmissionQueuePayload,
  parseUsageDocPayload,
  validateWithSchema,
} from "@eevee/protocol";

const MODEL_ID = "faux-1";

const DOC_PARSERS: Readonly<Record<string, (raw: unknown) => unknown>> = {
  "pi.live": parseLiveDocPayload,
  "pi.inbox": parseSubmissionQueuePayload,
  "pi.agent": parseAgentDocPayload,
  "pi.usage": parseUsageDocPayload,
};

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function lastUserText(context: TranscriptContext): string {
  const message = context.messages.findLast((item) => item.role === "user");
  return message?.role === "user" ? contentText(message.content) : "";
}

async function waitFor(check: () => Promise<boolean> | boolean, description: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function wireView(project: ProjectHandle): Promise<ConversationViewPayload> {
  const watch = await project.router.watch();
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
  for (const [kind, parse] of Object.entries(DOC_PARSERS)) {
    const raw = view.docs[kind];
    if (raw === undefined) continue;
    assert.notEqual(parse(raw), undefined, `${label}: ${kind} rejected: ${JSON.stringify(raw)}`);
  }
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
      workspaces: [dir] as const,
      modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
      limits: DEFAULT_PROJECT_LIMITS,
    };
    project = await openProject(new MemoryStorage(), {
      projectId: "contract",
      config: { current: () => config, subscribe: () => () => {} },
      models: () => models,
      settings: { retry: { enabled: false } },
      contextDirs: { globalDir: join(dir, "no-global") },
    });
    const opened = project;

    patchWatch = await opened.router.watch();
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
    const busyParsed = parseConversationView(busy);
    assert.equal(busyParsed.live.busy, true);
    assert.equal(busyParsed.queuedInputs.length, 1);
    assert.equal(busyParsed.agent.model?.modelId, MODEL_ID);

    releaseHold?.();
    await waitFor(
      async () => (await opened.snapshot()).router.activity === "idle",
      "router idle after tool call",
    );

    const settled = await wireView(opened);
    assertViewContract(settled, "settled");
    assert.ok(
      settled.entries.some((entry) => entry.model?.[0]?.role === "toolResult"),
      "settled view carries the tool result entry",
    );
    assert.equal(parseConversationView(settled).live.busy, false);
    assert.notEqual(settled.docs["pi.usage"], undefined);

    await opened.router.send("contract-fail");
    await waitFor(
      async () => (await opened.snapshot()).router.activity === "failed",
      "router failed",
    );

    const failed = await wireView(opened);
    assertViewContract(failed, "failed");
    assert.equal(parseConversationView(failed).live.runFailure?.reason, "model_error");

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
