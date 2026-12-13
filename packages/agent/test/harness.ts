import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  createModels,
  type FauxModelDefinition,
  type FauxProviderHandle,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type {
  Conversation,
  EntryRecord,
  HarnessSettings,
  Storage,
  ToolDiagnostic,
} from "@earendil-works/pi-durable";
import {
  type AgentChange,
  createRegistry,
  type Extension,
  Harness,
  type Registry,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { createBaseExtension } from "../src/context/index.ts";
import type { RunningCommand } from "../src/extensions/tasks/index.ts";

export type TestHarness = {
  readonly harness: Harness;
  readonly registry: Registry;
  readonly faux: FauxProviderHandle;
  readonly env: NodeExecutionEnv;
  readonly dir: string;
  createConversation(agent?: AgentChange): Promise<Conversation>;
  cleanup(): Promise<void>;
};

export type TestHarnessOptions = {
  readonly extensions?: readonly Extension[];
  readonly cwd?: string;
  readonly storage?: Storage;
  readonly env?: NodeExecutionEnv;
  readonly settings?: HarnessSettings;
  readonly model?: Omit<FauxModelDefinition, "id">;
};

export async function withTempDir(
  fn: (dir: string) => Promise<void>,
  options?: { readonly gitBoundary?: boolean },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-test-"));
  try {
    if (options?.gitBoundary) {
      await mkdir(join(dir, ".git"), { recursive: true });
      await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export type HarnessFixture = {
  readonly dir: string;
  readonly env: NodeExecutionEnv;
  cleanup(): Promise<void>;
};

export async function createHarnessFixture(): Promise<HarnessFixture> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tools-test-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  return {
    dir,
    env,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const ownsDir = options.env === undefined;
  const dir = options.env?.cwd ?? (await mkdtemp(join(tmpdir(), "eevee-harness-test-")));
  const env = options.env ?? new NodeExecutionEnv({ cwd: options.cwd ?? dir });
  const faux = fauxProvider({ models: [{ id: "faux-1", ...options.model }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const extension of options.extensions ?? []) {
    registry.install(extension);
  }
  const harness = await Harness.open(
    options.storage ?? new MemoryStorage(),
    {
      models,
      registry,
      env: () => env,
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    },
    BACKGROUND_CONTEXT,
  );

  const providerId = faux.provider.id;
  return {
    harness,
    registry,
    faux,
    env,
    dir,
    createConversation: (agent) =>
      harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: providerId, modelId: "faux-1" },
            extensions: (options.extensions ?? []) as never,
            ...agent,
          },
        },
        BACKGROUND_CONTEXT,
      ),
    cleanup: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      if (ownsDir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
}

export type ToolResultEntry = {
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
  diagnostics?: ToolDiagnostic[];
};

export async function toolResults(
  conversation: Conversation,
  limit = 500,
): Promise<ToolResultEntry[]> {
  const entries = await conversation.entries({}, limit, undefined, BACKGROUND_CONTEXT);
  const results: ToolResultEntry[] = [];
  for (const entry of entries.items) {
    if (entry.kind !== "pi.tool-result") continue;
    const model = (entry as { model?: unknown[] }).model;
    const data = (entry as { data?: { diagnostics?: ToolDiagnostic[] } }).data;
    const first = Array.isArray(model) ? (model[0] as ToolResultEntry) : undefined;
    if (first !== undefined) {
      results.push({
        ...first,
        ...(data?.diagnostics === undefined ? {} : { diagnostics: data.diagnostics }),
      });
    }
  }
  return results;
}

export function resultText(result: ToolResultEntry): string {
  return extractText(result.content);
}

export function toolMessage(name: string, args: Record<string, unknown>): AssistantMessage {
  return fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
}

export function textMessage(text: string): AssistantMessage {
  return fauxAssistantMessage(text);
}

export async function runTurn(
  th: TestHarness,
  conversation: Conversation,
  responses?: readonly FauxResponseStep[],
  content = "go",
  options?: { readonly append?: boolean },
): Promise<ToolResultEntry[]> {
  if (responses !== undefined) {
    if (options?.append) th.faux.appendResponses([...responses]);
    else th.faux.setResponses([...responses]);
  }
  const submission = await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT);
  await submission.wait(BACKGROUND_CONTEXT);
  return toolResults(conversation);
}

export async function conversationEntries(
  conversation: Conversation,
  limit = 500,
): Promise<EntryRecord[]> {
  const entries = await conversation.entries({}, limit, undefined, BACKGROUND_CONTEXT);
  return [...entries.items];
}

export async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function promptInput(
  cwd: string | undefined,
  tools: readonly string[] = ["read"],
  callable: readonly string[] = [],
): never {
  return {
    conversationId: 1,
    agent: {
      tools: tools.map((name) => ({ name })),
      thinkingLevel: "off",
      extensions: [],
      callable: callable.map((name) => ({ name })),
      deferred: [],
      sections: [],
      cwd,
    },
    env: undefined,
    shown: {},
    read: {},
  } as never;
}

export function sectionByKey(extension: ReturnType<typeof createBaseExtension>, key: string) {
  const found = (extension.sections ?? []).find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`expected section ${key}`);
  return found;
}

export function makeRunningCommand(overrides: Partial<RunningCommand> = {}): RunningCommand {
  const running: RunningCommand = {
    shell: "bash",
    command: "cmd",
    rewrittenNul: false,
    settled: false,
    ready: Promise.resolve(),
    killed: false,
    done: new Promise(() => {}),
    output: () => ({ text: "", totalBytes: 0, droppedBytes: 0 }),
    outputBytes: () => ({ bytes: Buffer.alloc(0), totalBytes: 0, droppedBytes: 0 }),
    onOutput: () => () => {},
    kill: () => {},
    detachCancel: () => {},
  };
  Object.defineProperties(running, Object.getOwnPropertyDescriptors(overrides));
  return running;
}

export function commandWithText(
  initial: string,
  overrides: Partial<RunningCommand> = {},
): {
  readonly running: RunningCommand;
  setText(text: string): void;
  appendText(text: string): void;
} {
  let text = initial;
  const running = makeRunningCommand({
    output: () => {
      const value = Buffer.byteLength(text, "utf8");
      return { text, totalBytes: value, droppedBytes: 0 };
    },
    outputBytes: () => {
      const value = Buffer.from(text, "utf8");
      return { bytes: value, totalBytes: value.length, droppedBytes: 0 };
    },
  });
  Object.defineProperties(running, Object.getOwnPropertyDescriptors(overrides));
  return {
    running,
    setText: (value) => {
      text = value;
    },
    appendText: (value) => {
      text += value;
    },
  };
}
