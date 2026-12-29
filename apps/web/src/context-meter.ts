import {
  type AgentState,
  type EntryRecordPayload,
  estimateContextTokens,
  estimateMessageTokens,
  type Message,
} from "@eevee/protocol";
import { asRecord } from "./transcript-tools.ts";

export function contextUsage(entries?: readonly EntryRecordPayload[]) {
  if (!entries?.length) return undefined;
  const marker = entries.findLastIndex((entry) => entry.head !== undefined);
  const tail = entries.slice(marker + 1).flatMap((entry) => entry.model ?? []);
  const estimate = estimateContextTokens(tail as unknown as Message[]);
  if (estimate.usageTokens || marker < 0) return tail.length ? estimate.tokens : undefined;

  const head = entries[marker]?.head;
  const start = entries.findIndex((entry) => entry.id === head);
  if (start < 0) return undefined;
  let tokens = estimate.tokens;
  for (const entry of entries.slice(start, marker + 1)) {
    if (entry.head !== undefined && entry !== entries[marker]) continue;
    for (const message of entry.model ?? []) tokens += estimateMessageTokens(message as Message);
  }
  return tokens;
}

export function contextRingTone(percent: number, warm: boolean) {
  if (warm || percent >= 85) return "critical";
  return percent >= 60 ? "accent" : "soft";
}

export function contextMeterState({
  used,
  contextWindow,
  compactionPolicy,
  provider,
  modelId,
}: {
  used: number;
  contextWindow: number;
  compactionPolicy?: AgentState["compaction"];
  provider: string;
  modelId: string;
}) {
  const overrides = asRecord(compactionPolicy?.modelOverrides);
  const override = asRecord(overrides[`${provider}/${modelId}`]);
  const reserve = override.reserveTokens ?? compactionPolicy?.reserveTokens;
  const enabled = override.enabled ?? compactionPolicy?.enabled;
  const limit =
    typeof reserve === "number" && reserve > 0 && reserve < contextWindow
      ? contextWindow - reserve
      : contextWindow;
  return {
    limit,
    percent: Math.min(100, Math.round((used / limit) * 100)),
    warm: enabled !== false && used >= limit * 0.9,
  };
}
