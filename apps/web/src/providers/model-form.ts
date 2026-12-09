import {
  type BuiltinModelCandidate,
  type ModelDetail,
  THINKING_LEVELS,
  type ThinkingLevelConfig,
  type UpsertProviderModelRequest,
} from "@eevee/protocol";
import { type Translate, translate } from "../i18n-core.ts";

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

export function modelFields(model?: ModelDetail) {
  return {
    id: model?.id ?? "",
    name: model?.name ?? "",
    contextWindow: model?.contextWindow.toString() ?? "",
    maxTokens: model?.maxTokens.toString() ?? "",
    input: model?.input ?? (["text"] as ModelDetail["input"]),
    reasoning: model?.reasoning ?? false,
    thinkingLevels: model?.thinkingLevels,
  };
}

export function emptyThinkingLevels(): ThinkingLevelConfig {
  return Object.fromEntries(
    THINKING_LEVELS.map((level) => [level, { enabled: level === "off", inherited: true }]),
  ) as ThinkingLevelConfig;
}

export function matchModelFields(
  fields: ReturnType<typeof modelFields>,
  candidate: BuiltinModelCandidate,
) {
  return {
    ...fields,
    name: candidate.name,
    contextWindow: String(candidate.contextWindow),
    maxTokens: String(candidate.maxTokens),
    input: candidate.input,
    reasoning: candidate.reasoning,
  };
}

export function modelPatch(
  fields: ReturnType<typeof modelFields>,
  model?: ModelDetail,
  t: Translate = translate.bind(undefined, "en"),
): UpsertProviderModelRequest {
  if (!model && !fields.id.trim()) throw new Error(t("Model ID is required."));
  const initial = modelFields(model);
  const request: UpsertProviderModelRequest = model ? {} : { id: fields.id.trim() };
  if (fields.name.trim() !== initial.name) request.name = fields.name.trim() || null;
  for (const key of ["contextWindow", "maxTokens"] as const) {
    if (fields[key] !== initial[key]) {
      const value = fields[key] === "" ? null : Number(fields[key]);
      if (value !== null && (!Number.isSafeInteger(value) || value < 0))
        throw new Error(t("Token counts must be nonnegative integers."));
      request[key] = value;
    }
  }
  if (JSON.stringify(fields.input) !== JSON.stringify(initial.input)) {
    if (!fields.input.length) throw new Error(t("Select at least one input type."));
    request.input = fields.input;
  }
  if (fields.reasoning !== initial.reasoning) request.reasoning = fields.reasoning;
  if (JSON.stringify(fields.thinkingLevels) !== JSON.stringify(initial.thinkingLevels))
    request.thinkingLevels = fields.thinkingLevels ?? null;
  return request;
}
