import {
  type CodemodeRun,
  type CodemodeRunOptions,
  CodemodeSandbox,
} from "@earendil-works/pi-codemode";
import { defineExtension, hook, NestedCallDoc, ToolTask } from "@earendil-works/pi-durable";
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension as createDurableCodemodeExtension,
} from "@earendil-works/pi-durable/codemode";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { type FileOperation, isFileTool } from "../../shared/file-ops.ts";
import { isRecord } from "../../shared/guards.ts";
import { AGENT_EXTENSIONS } from "../index.ts";

const MEMORY_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

class EeveeCodemodeSandbox extends CodemodeSandbox {
  readonly #timeoutMs: number;

  constructor(timeoutMs: number) {
    super({ timeoutMs, memoryLimitBytes: MEMORY_BYTES });
    this.#timeoutMs = timeoutMs;
  }

  override start(code: string, options: CodemodeRunOptions): CodemodeRun {
    return super.start(code, {
      ...options,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
    });
  }
}

const recordFileOperations = hook(ToolTask, {
  async afterTool(call, result, api, context) {
    const details = result.details;
    if (call.parent && isFileTool(call.name) && !result.isError) {
      const path = call.arguments.path;
      if (typeof path !== "string" || !path || (details !== undefined && !isRecord(details)))
        return;
      return { ...result, details: { ...details, filePath: path } };
    }
    if (call.name !== CODEMODE_TOOL_NAME || !isRecord(details) || !Array.isArray(details.calls))
      return;

    // Code Mode truncates arguments in its preview. The nested result survives replay until the parent settles.
    const fileOps: FileOperation[] = [];
    for (const row of details.calls) {
      if (
        !isRecord(row) ||
        !isFileTool(row.name) ||
        row.status !== "ok" ||
        typeof row.id !== "number"
      )
        continue;
      const nested = await api.snapshot(NestedCallDoc, api.taskId, `c${row.id}`, context);
      const saved = nested?.result?.details;
      if (isRecord(saved) && typeof saved.filePath === "string") {
        fileOps.push({ name: row.name, path: saved.filePath });
      }
    }
    if (fileOps.length) return { ...result, details: { ...details, fileOps } };
  },
});

export function createCodemodeExtension(options: { readonly timeoutMs?: number } = {}) {
  const sandbox = new EeveeCodemodeSandbox(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const upstream = createDurableCodemodeExtension({ sandbox, models: false });
  const tools = (upstream.tools ?? []).map((tool) =>
    withToolPromptMeta(tool, {
      promptSnippet: "Run JavaScript that calls tools",
      promptGuidelines: [
        "Use codemode when it helps to batch independent calls (Promise.allSettled), chain tools, or filter large results.",
      ],
    }),
  );
  return defineExtension({
    name: AGENT_EXTENSIONS.codemode,
    tools,
    hooks: [recordFileOperations],
    ...(upstream.sections === undefined ? {} : { sections: upstream.sections }),
  });
}
