import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAbortSignal } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import { type CodemodeJsonSchema, CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, defineTool, type JsonObject } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { AGENT_EXTENSIONS } from "../index.ts";

const MEMORY_BYTES = 32 * 1024 * 1024;
const OUTPUT_BYTES = 16 * 1024;
const MAX_CALL_BYTES = 512 * 1024;
const MAX_CALLS = 64;

async function limitOutput(text: string): Promise<string> {
  const bytes = Buffer.from(text);
  if (bytes.length <= OUTPUT_BYTES) return text;
  const path = join(await mkdtemp(join(tmpdir(), "eevee-codemode-")), "output.json");
  await writeFile(path, bytes, { mode: 0o600 });
  return `${bytes.subarray(0, OUTPUT_BYTES - 1024).toString("utf8")}\n… Output truncated. Full output: ${path}`;
}

export function createCodemodeExtension(options: { readonly timeoutMs?: number } = {}) {
  const codemode = defineTool({
    name: "codemode",
    description:
      "Run JavaScript in a sandbox using structured tools. Omit code to list tool names, or pass inspect to see selected schemas. Call tools with await tools[name](args); batch independently with Promise.allSettled. Return compact results.",
    callers: ["model"],
    executionMode: "sequential",
    parameters: obj({
      code: opt(str({ minLength: 1, maxLength: 32_768 })),
      inspect: opt(arr(str(), { maxItems: 20 })),
    }),
    execute: async ({ code, inspect }, api, context) => {
      const { callable } = await api.agent(context);
      const tools = callable.filter((tool) => tool.structuredOutputSchema !== undefined);
      if (code === undefined) {
        const result =
          inspect === undefined
            ? tools.map(({ name, description }) => ({ name, description }))
            : tools
                .filter((tool) => inspect.includes(tool.name))
                .map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                  structuredOutputSchema: tool.structuredOutputSchema,
                }));
        return { output: [{ type: "text", text: await limitOutput(JSON.stringify(result)) }] };
      }

      let calls = 0;
      const nestedTools: JsonObject[] = [];
      const sandbox = new CodemodeSandbox({
        timeoutMs: options.timeoutMs ?? 30_000,
        memoryLimitBytes: MEMORY_BYTES,
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as CodemodeJsonSchema,
          outputSchema: tool.structuredOutputSchema as CodemodeJsonSchema,
          execute: async (args, { signal }) => {
            if (++calls > MAX_CALLS) throw new Error("Codemode tool call limit exceeded");
            const input = args ?? {};
            if (
              !isJsonValue(input) ||
              typeof input !== "object" ||
              input === null ||
              Array.isArray(input) ||
              Buffer.byteLength(JSON.stringify(input)) > MAX_CALL_BYTES
            ) {
              throw new Error("Expected a bounded JSON object as the tool argument");
            }
            const key = `call-${calls}`;
            const displayArgs = Object.fromEntries(
              Object.entries(input)
                .slice(0, 24)
                .flatMap<readonly [string, string | number | boolean]>(([name, value]) =>
                  typeof value === "string"
                    ? [[name.slice(0, 80), value.length > 240 ? `${value.slice(0, 239)}…` : value]]
                    : typeof value === "number" || typeof value === "boolean"
                      ? [[name.slice(0, 80), value]]
                      : [],
                ),
            );
            const child: JsonObject = {
              callId: `${api.callId}/${key}`,
              name: tool.name,
              arguments: displayArgs,
            };
            nestedTools.push(child);
            const result = await api.executeTool(
              tool.name,
              input,
              withAbortSignal(signal, context),
              { key, progress: true },
            );
            child.isError = result.isError;
            if (result.isError) {
              const message = result.diagnostics.find((item) => item.severity === "error")?.message;
              if (message !== undefined) child.error = message.slice(0, 1024);
              throw new Error(message ?? `${tool.name} failed`);
            }
            const output = result.structuredOutput ?? null;
            if (Buffer.byteLength(JSON.stringify(output)) > MAX_CALL_BYTES) {
              throw new Error(`${tool.name} result exceeds the codemode tool result limit`);
            }
            return output;
          },
        })),
      });
      try {
        const result = await sandbox.execute(code, { signal: context.abortSignal });
        const text = JSON.stringify(
          result.ok
            ? { value: result.value, output: result.output }
            : { error: result.error, output: result.output },
        );
        return {
          output: [{ type: "text", text: await limitOutput(text) }],
          details: { nestedTools },
          ...(result.ok ? {} : { isError: true }),
        };
      } finally {
        await sandbox.close();
      }
    },
  });
  withToolPromptMeta(codemode, {
    promptSnippet: "Run JavaScript in a sandbox with access to nested tools",
    promptGuidelines: [
      "In codemode scripts, call nested tools with await tools[name](args). Pass inspect with tool names to see their schemas.",
      "Use codemode for nested ls, find, and grep operations. Batch independent calls with Promise.allSettled and return only what you need.",
    ],
  });
  return defineExtension({ name: AGENT_EXTENSIONS.codemode, tools: [codemode] });
}
