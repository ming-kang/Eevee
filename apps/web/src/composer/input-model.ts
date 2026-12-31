import {
  type AgentState,
  type EntryRecordPayload,
  estimateContextTokens,
  estimateMessageTokens,
  extractContentText,
  type LiveState,
  type Message,
  type ModelInfo,
  routerInputData,
  workspaceMentions,
} from "@eevee/protocol";

import type { Draft } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";

const selections = new WeakMap<
  Draft,
  { start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"]; top?: number }
>();

export function applyTextEdit(
  store: DraftStore,
  { text, cursor }: { text: string; cursor: number },
) {
  store.change((draft) => ({ ...draft, text }));
  const { draft } = store.snapshot();
  if (draft.text !== text) return;
  selections.set(draft, { start: cursor, end: cursor, direction: "none" });
  store.focus(true);
}

export function rememberSelection(draft: Draft, area: HTMLTextAreaElement) {
  if (area.value === draft.text)
    selections.set(draft, {
      start: area.selectionStart,
      end: area.selectionEnd,
      direction: area.selectionDirection,
      top: area.scrollTop,
    });
}

export function restoreSelection(draft: Draft, area: HTMLTextAreaElement, focus = false) {
  const saved = selections.get(draft);
  if (!saved && !focus) return;
  if (focus) area.focus({ preventScroll: true });
  area.setSelectionRange(
    saved?.start ?? draft.text.length,
    saved?.end ?? draft.text.length,
    saved?.direction,
  );
  if (saved?.top !== undefined) area.scrollTop = saved.top;
  if (focus) selections.delete(draft);
}

export function blocksCompaction(draft: Draft) {
  return !!(
    draft.pastes.length ||
    draft.attachments.length ||
    draft.annotations.length ||
    draft.returned ||
    workspaceMentions(draft.text).length
  );
}

export function shouldExpand(expanded: boolean, height: number, line: number, extras: boolean) {
  return extras || height > line + (expanded ? 1 : 4);
}

export function composing(event: Pick<KeyboardEvent, "isComposing" | "keyCode">, active: boolean) {
  return active || event.isComposing || event.keyCode === 229;
}

export function enterAction(
  event: Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "metaKey" | "altKey">,
  modifier: boolean,
) {
  if (event.altKey) return "newline";
  return event.shiftKey || (modifier && !event.ctrlKey && !event.metaKey) ? "newline" : "send";
}

export function recall(entries: readonly EntryRecordPayload[]) {
  const texts: string[] = [];
  for (const entry of entries) {
    const text =
      routerInputData(entry)?.text ??
      (entry.kind === "pi.user"
        ? entry.model?.map(({ content }) => extractContentText(content)).join("\n")
        : undefined);
    if (text && texts.at(-1) !== text) texts.push(text);
  }
  return texts;
}

export function stoppable(live?: LiveState) {
  return !!(
    live?.run !== undefined ||
    live?.generation?.retry ||
    live?.compactions?.some((task) => task.blocking || task.trigger === "manual")
  );
}

export function contextUsage(entries: readonly EntryRecordPayload[]) {
  const marker = entries.findLastIndex((entry) => entry.head !== undefined);
  const tail = entries.slice(marker + 1).flatMap((entry) => entry.model ?? []);
  const estimate = estimateContextTokens(tail as unknown as Message[]);
  if (estimate.usageTokens || marker < 0) return tail.length ? estimate.tokens : undefined;
  const start = entries.findIndex((entry) => entry.id === entries[marker]?.head);
  if (start < 0) return;
  let tokens = estimate.tokens;
  for (const entry of entries.slice(start, marker + 1)) {
    if (entry.head !== undefined && entry !== entries[marker]) continue;
    for (const msg of entry.model ?? []) tokens += estimateMessageTokens(msg as Message);
  }
  return tokens;
}

export function tokenSize(tokens: number) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`;
  return `${tokens}`;
}

export function meter(
  used: number | undefined,
  model?: Pick<ModelInfo, "provider" | "id" | "contextWindow">,
  policy?: AgentState["compaction"],
) {
  if (used === undefined || !model?.contextWindow) return;
  const overrides = policy?.modelOverrides?.[`${model.provider}/${model.id}`];
  const reserve = overrides?.reserveTokens ?? policy?.reserveTokens ?? 0;
  const limit = model.contextWindow - (reserve > 0 && reserve < model.contextWindow ? reserve : 0);
  return { used, limit, percent: Math.min(100, Math.round((100 * used) / limit)) };
}
