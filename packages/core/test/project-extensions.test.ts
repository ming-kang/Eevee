import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import {
  createRegistry,
  type Extension,
  type HookApi,
  ToolResultEntry,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { ImageLimits, ImageProcessor, PreparedImage } from "@earendil-works/pi-durable/tools";
import { TaskManager } from "@eevee/agent";
import type { ProjectConfig } from "../src/project-config.ts";
import { installProjectExtensions } from "../src/project-extensions.ts";
import { fauxResponses, lastNonSystem, messageText, openTestProject } from "./project-fixture.ts";

const PNG_BYTES = (() => {
  const bytes = new Uint8Array(48);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  new DataView(bytes.buffer).setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(33, 0);
  bytes.set([0x49, 0x44, 0x41, 0x54], 37);
  return bytes;
})();
const FITTED_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const FITTED_BASE64 = Buffer.from(FITTED_BYTES).toString("base64");

type AfterTool = (
  call: { parent?: { taskId: number; callId: string }; name?: string },
  result: { output?: Array<{ type: string; data?: string; mimeType?: string; text?: string }> },
  api: HookApi,
  context: typeof BACKGROUND_CONTEXT,
) => Promise<
  | {
      output?: Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
      diagnostics?: Array<{ code?: string }>;
    }
  | undefined
>;

function fakeProcessor(): { processor: ImageProcessor; inputs: Uint8Array[] } {
  const inputs: Uint8Array[] = [];
  const processor: ImageProcessor = {
    prepare: async (
      bytes: Uint8Array,
      _mimeType: string,
      _limits: ImageLimits,
    ): Promise<PreparedImage> => {
      inputs.push(bytes);
      return {
        data: FITTED_BASE64,
        mimeType: "image/png",
        resized: { from: { width: 4000, height: 3000 }, to: { width: 800, height: 600 } },
      };
    },
  };
  return { processor, inputs };
}

test("installProjectExtensions installs fit-images last and fits non-nested tool images via processor", async () => {
  const registry = createRegistry();
  const { processor, inputs } = fakeProcessor();
  installProjectExtensions({
    registry,
    config: () => ({}) as ProjectConfig,
    work: {} as Parameters<typeof installProjectExtensions>[0]["work"],
    contextDirs: { globalDir: undefined, userHomeDir: null },
    extensions: [],
    taskManager: new TaskManager(),
    snapshot: async () => undefined,
    checkpoint: async () => ({ blocks: [] }),
    getHarness: () => {
      throw new Error("no harness in unit test");
    },
    signal: new AbortController().signal,
    imageProcessor: processor,
  });
  const snapshot = registry.snapshot();
  const fitExtension: Extension | undefined = snapshot.extension("fit-images");
  assert.ok(fitExtension);
  assert.equal(snapshot.installed().at(-1)?.name, "fit-images");

  const afterTool = fitExtension.hooks?.find((h) => h.task === ToolTask.definition.name)
    ?.handlers as { afterTool: AfterTool } | undefined;
  assert.ok(afterTool);
  const api = {
    conversationId: 1,
    snapshot: async () => ({ model: { provider: "faux", modelId: "faux-1" } }),
    models: { getModel: () => undefined },
  } as unknown as HookApi;

  const result = {
    output: [
      { type: "text", text: "screenshot" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ],
  };
  const fitted = await afterTool.afterTool(
    { name: "mcp_screenshot" },
    result,
    api,
    BACKGROUND_CONTEXT,
  );
  const image = fitted?.output?.find((item) => item.type === "image");
  assert.equal(image?.data, FITTED_BASE64);
  assert.equal(fitted?.output?.[0]?.text, "screenshot");
  assert.ok(fitted?.diagnostics?.some((d) => d.code === "image"));
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0], PNG_BYTES);

  const nested = await afterTool.afterTool(
    { name: "mcp_screenshot", parent: { taskId: 5, callId: "outer" } },
    result,
    api,
    BACKGROUND_CONTEXT,
  );
  assert.equal(nested, undefined);
  assert.equal(inputs.length, 1);
});

test("project tool results write fitted images into transcript and model context", async (t) => {
  const { processor, inputs } = fakeProcessor();
  const f = await openTestProject({
    setup: async (dir) => {
      await writeFile(join(dir, "photo.png"), PNG_BYTES);
    },
    project: { imageProcessor: processor },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).includes("Inspect photo")) {
        return fauxAssistantMessage([fauxToolCall("read", { path: "photo.png" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult") return fauxAssistantMessage("Saw the image.");
      return fauxAssistantMessage("Done.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Inspect photo.png");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);

  const page = await f.project.root.entries(
    { order: "ascending" },
    100,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const toolEntry = page.items.find(
    (entry) => ToolResultEntry.is(entry) && entry.model?.some((m) => m.role === "toolResult"),
  );
  assert.ok(toolEntry && ToolResultEntry.is(toolEntry));
  const toolResult = toolEntry.model?.find((m) => m.role === "toolResult");
  const image = toolResult?.content.find((part): part is ImageContent => part.type === "image");
  assert.ok(image);
  assert.equal(image.data, FITTED_BASE64);
  assert.ok(inputs.length >= 1);
  assert.deepEqual(inputs[0], PNG_BYTES);
});
