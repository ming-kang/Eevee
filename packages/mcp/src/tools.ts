import { copyJson } from "@earendil-works/chord/json";
import type { ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  createMcpResultSchema,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  type LlmContent,
  limitMcpContent,
  type McpOutputSaver,
  type McpRequestOptions,
  type Tool as McpTool,
  normalizeMcpInputSchema,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { errorMessage, isRecord } from "@eevee/agent";
import { getMcpToolExposure, type McpServerConfig } from "./config.ts";
import { READ_MCP_RESOURCE_TOOL_NAME } from "./resources.ts";

export { createMcpResultSchema };

export type McpToolDetails = {
  readonly server: string;
  readonly tool: string;
  readonly fullOutputPath?: string;
};

function textOf(content: readonly LlmContent[]): string {
  return content
    .filter((block): block is Extract<LlmContent, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export type ConvertMcpResultOptions = {
  readonly saveOutput?: McpOutputSaver;
};

export async function convertMcpResult(
  server: string,
  tool: string,
  result: CallToolResult,
  options: ConvertMcpResultOptions = {},
): Promise<ToolExecutionResult<McpToolDetails>> {
  const converted = await toMcpModelContent(server, result, {
    ...(options.saveOutput === undefined ? {} : { saveOutput: options.saveOutput }),
    readResourceTool: READ_MCP_RESOURCE_TOOL_NAME,
  });
  if (result.isError === true && textOf(converted) === "") {
    converted.push({ type: "text", text: `MCP tool ${server}/${tool} returned an error` });
  }
  const limited = await limitMcpContent(converted, options.saveOutput);
  const { _meta: _ignored, ...rest } = result;
  return {
    output: limited.content,
    details: {
      server,
      tool,
      ...(limited.fullOutputPath === undefined ? {} : { fullOutputPath: limited.fullOutputPath }),
    },
    structuredOutput: copyJson(rest, { omitUndefinedProperties: true }),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

export type McpToolCaller = (
  name: string,
  args: Record<string, unknown>,
  options: McpRequestOptions,
) => Promise<CallToolResult>;

export type AdaptMcpToolsOptions = {
  readonly server: string;
  readonly tools: readonly McpTool[];
  readonly config: McpServerConfig;
  readonly timeoutMs: number;
  readonly callTool: McpToolCaller;
  readonly saveOutput?: McpOutputSaver;
};

const ROOT_COMBINATORS = ["allOf", "anyOf", "oneOf"] as const;

function mergeRootBranches(
  branches: readonly unknown[],
  mode: (typeof ROOT_COMBINATORS)[number],
  targetProperties: Record<string, unknown>,
  existingRequired: readonly string[],
): string[] {
  const objectBranches = branches.filter((branch): branch is Record<string, unknown> =>
    isRecord(branch),
  );
  const branchRequiredSets: Set<string>[] = [];
  for (const branch of objectBranches) {
    if (isRecord(branch.properties)) {
      for (const [key, propSchema] of Object.entries(branch.properties)) {
        if (!(key in targetProperties)) targetProperties[key] = propSchema;
      }
    }
    const req = Array.isArray(branch.required)
      ? branch.required.filter((item): item is string => typeof item === "string")
      : [];
    branchRequiredSets.push(new Set(req));
  }
  const required = new Set(existingRequired);
  if (mode === "allOf") {
    for (const set of branchRequiredSets) {
      for (const key of set) required.add(key);
    }
  } else if (branchRequiredSets.length > 0) {
    const [first, ...rest] = branchRequiredSets;
    for (const key of first ?? []) {
      if (rest.every((set) => set.has(key))) required.add(key);
    }
  }
  return [...required];
}

function inferEnumType(values: readonly unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  const first = typeof values[0];
  if (
    (first === "string" || first === "number" || first === "boolean") &&
    values.every((item) => typeof item === first)
  ) {
    return first;
  }
  return undefined;
}

function normalizeUnion(branches: unknown): Record<string, unknown> {
  if (!Array.isArray(branches)) return {};
  const variants = branches.map(ensureTypedSubschemas);
  if (
    variants.length === 2 &&
    variants.some((variant) => isRecord(variant) && variant.type === "null")
  ) {
    const concrete = variants.find(
      (variant) => isRecord(variant) && typeof variant.type === "string" && variant.type !== "null",
    );
    if (isRecord(concrete)) return concrete;
  }
  if (variants.length === 0 || !variants.every(isRecord)) return {};
  const firstType = variants[0]?.type;
  const type = variants.every((variant) => variant.type === firstType)
    ? firstType
    : variants.every((variant) => variant.type === "integer" || variant.type === "number")
      ? "number"
      : undefined;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") return {};
  return variants.every((variant) => Array.isArray(variant.enum))
    ? { type, enum: [...new Set(variants.flatMap((variant) => variant.enum as unknown[]))] }
    : { type };
}

function ensureTypedSubschemas(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((item) => ensureTypedSubschemas(item));
  if (!isRecord(node)) return node;
  const { const: constant, anyOf, oneOf, allOf: _allOf, not: _not, ...keywords } = node;
  let copy: Record<string, unknown> = keywords;
  const constantType = inferEnumType([constant]);
  if (constantType !== undefined) {
    copy.enum = [constant];
    copy.type ??= constantType;
  }
  if (copy.type === undefined && Array.isArray(copy.enum)) {
    const inferred = inferEnumType(copy.enum);
    if (inferred !== undefined) copy.type = inferred;
  }
  if (copy.type === undefined) {
    if (isRecord(copy.properties)) copy.type = "object";
    else if (copy.items !== undefined) copy.type = "array";
  }
  if (isRecord(copy.properties)) {
    copy.properties = Object.fromEntries(
      Object.entries(copy.properties).map(([key, value]) => [key, ensureTypedSubschemas(value)]),
    );
  }
  for (const key of ["items", "additionalProperties"]) {
    if (copy[key] !== undefined) copy[key] = ensureTypedSubschemas(copy[key]);
  }
  for (const branches of [anyOf, oneOf]) {
    const union = normalizeUnion(branches);
    if (copy.type === undefined || copy.type === union.type) copy = { ...union, ...copy };
  }
  return copy;
}

export function sanitizeMcpToolParameters(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = normalizeMcpInputSchema(schema);
  const {
    anyOf: rootAnyOf,
    oneOf: rootOneOf,
    allOf: rootAllOf,
    not: _rootNot,
    ...rest
  } = normalized;
  const properties: Record<string, unknown> = isRecord(rest.properties)
    ? { ...rest.properties }
    : {};
  let required = Array.isArray(rest.required)
    ? rest.required.filter((item): item is string => typeof item === "string")
    : [];

  for (const [mode, branches] of [
    ["allOf", rootAllOf],
    ["anyOf", rootAnyOf],
    ["oneOf", rootOneOf],
  ] as const) {
    if (Array.isArray(branches)) {
      required = mergeRootBranches(branches, mode, properties, required);
    }
  }

  return ensureTypedSubschemas({
    ...rest,
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : rest.required !== undefined ? { required: [] } : {}),
  }) as Record<string, unknown>;
}

export function adaptMcpTools(options: AdaptMcpToolsOptions): ToolRegistration[] {
  const { server, config } = options;
  const taken = new Set<string>();
  const registrations: ToolRegistration[] = [];

  for (const tool of options.tools) {
    const exposure = getMcpToolExposure(config, tool.name);
    if (exposure === "hidden") continue;
    const name = createMcpToolName(server, tool.name, (candidate) => taken.has(candidate));
    taken.add(name);
    const title = tool.title ?? tool.annotations?.title;
    const parameters = sanitizeMcpToolParameters(tool.inputSchema);
    const declarable = isMcpInputSchemaDeclarable(parameters);
    registrations.push({
      name,
      description:
        tool.description?.trim() || title || `MCP tool ${tool.name} from server ${server}`,
      parameters,
      structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
      ...(declarable
        ? exposure === "deferred"
          ? { deferred: true as const }
          : {}
        : { callers: ["tools"] as const }),
      replay: tool.annotations?.readOnlyHint === true ? "safe" : "unsafe",
      execute: async (args, _api, context): Promise<ToolExecutionResult<McpToolDetails>> => {
        try {
          const result = await options.callTool(tool.name, isRecord(args) ? args : {}, {
            signal: context.abortSignal,
            timeoutMs: options.timeoutMs,
          });
          return await convertMcpResult(server, tool.name, result, {
            saveOutput: options.saveOutput,
          });
        } catch (error) {
          return {
            output: [
              {
                type: "text",
                text: `MCP tool ${server}/${tool.name} failed: ${errorMessage(error)}`,
              },
            ],
            details: { server, tool: tool.name },
            isError: true,
          };
        }
      },
    });
  }

  return registrations;
}
