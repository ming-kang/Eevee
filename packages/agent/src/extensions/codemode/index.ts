import type { Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { codemodeSection, offeredToolsLine } from "@earendil-works/pi-codemode/discovery";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { defineExtension, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  type CodemodeToolInput,
  createCodemodeExtension as createDurableCodemodeExtension,
  DEFAULT_CODEMODE_INLINE_BUDGET,
  discoveryCatalog,
} from "@earendil-works/pi-durable/codemode";
import { AGENT_EXTENSIONS } from "../index.ts";

const MEMORY_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function withDefaultTimeoutMs(code: string, defaultMs: number): string {
  if (!Number.isSafeInteger(defaultMs) || defaultMs <= 0 || defaultMs > MAX_TIMEOUT_MS) return code;
  const parsed = parseCodemodeSource(code);
  if (parsed.options.timeoutMs !== undefined) return code;
  const directive = `// @options: ${JSON.stringify({
    ...(parsed.options.maxOutputTokens === undefined
      ? {}
      : { max_output_tokens: parsed.options.maxOutputTokens }),
    timeout_ms: defaultMs,
  })}`;
  return parsed.code.startsWith("\n") ? directive + parsed.code : `${directive}\n${code}`;
}

export function createCodemodeExtension(options: { readonly timeoutMs?: number } = {}) {
  const defaultMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: MEMORY_BYTES });
  const upstream = createDurableCodemodeExtension({ sandbox, models: false });
  const defaultSeconds = Math.round(defaultMs / 1000);
  const tools = (upstream.tools ?? []).map((tool) => ({
    ...tool,
    description: `Run the body of an async function as plain JavaScript without Node or browser APIs. Send code, not JSON or a fenced block. Use it to batch independent calls (Promise.allSettled), chain tools or filter results.
Call await tools.<name>(args). The \`codemode\` section lists script tools and namespaces; not every tool offered directly is callable here. Use return await api(...) for signatures, documentation or a search like {query: "find files"}. Calls return structured values or text. Catch rejections and check returned error fields.
Send results with return, text(), console.log() or image(dataUrlOrImageBlock). exit() stops the script. store(key, value) and load(key) share data across calls.
Default timeout: ${defaultSeconds}s across the whole call. Optional first line: // @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`,
    execute: (args: CodemodeToolInput, api: ToolExecutionApi, context: Context) =>
      tool.execute({ ...args, code: withDefaultTimeoutMs(args.code, defaultMs) }, api, context),
  }));
  const catalog = section("codemode", ({ agent }) => {
    const available = discoveryCatalog({
      ...agent,
      callable: agent.callable.filter((tool) => !tool.deferred),
    });
    const names = codemodeSection(available, DEFAULT_CODEMODE_INLINE_BUDGET);
    const results = offeredToolsLine(available.tools.filter((tool) => !tool.namespace))?.replace(
      "the tools you are offered",
      "the tools listed by name",
    );
    return [names, results].filter(Boolean).join("\n") || undefined;
  });
  return defineExtension({
    ...upstream,
    name: AGENT_EXTENSIONS.codemode,
    tools,
    sections: [catalog],
  });
}
