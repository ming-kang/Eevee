import {
  type CodemodeRun,
  type CodemodeRunOptions,
  CodemodeSandbox,
} from "@earendil-works/pi-codemode";
import { defineExtension } from "@earendil-works/pi-durable";
import { createCodemodeExtension as createDurableCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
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

export function createCodemodeExtension(options: { readonly timeoutMs?: number } = {}) {
  const sandbox = new EeveeCodemodeSandbox(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const upstream = createDurableCodemodeExtension({ sandbox, models: false });
  const tools = (upstream.tools ?? []).map((tool) =>
    withToolPromptMeta(tool, {
      promptSnippet: "Run JavaScript in a sandbox with access to nested tools",
      promptGuidelines: [
        "Before using a nested tool in codemode, return await api(...) to check its signature; call tools with await tools.<name>(args) and batch independent calls with Promise.allSettled.",
        "Use codemode for nested ls, find, and grep operations, returning only what you need.",
      ],
    }),
  );
  return defineExtension({
    name: AGENT_EXTENSIONS.codemode,
    tools,
    ...(upstream.sections === undefined ? {} : { sections: upstream.sections }),
  });
}
