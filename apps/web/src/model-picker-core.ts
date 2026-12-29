import type { ModelChoice, ModelInfo, ThinkingLevel, WorkerProfile } from "@eevee/protocol";

import type { LocaleKey } from "./i18n-core.ts";

export const profileTasks = {
  Quick: "Simple, well-scoped tasks",
  Balanced: "Research, writing, and execution",
  Precise: "Complex reasoning and high-stakes work",
} as const satisfies Record<WorkerProfile, LocaleKey>;

export function modelKey(model: Pick<ModelInfo, "provider" | "id">) {
  return JSON.stringify([model.provider, model.id]);
}

export function groupModels(
  models: readonly ModelInfo[],
  query: string,
  providerLabel?: (provider: string) => string,
) {
  const available = models.filter((model) => model.available);
  const search = query.trim().toLowerCase();
  if (search) {
    const words = search.split(/\s+/);
    return [
      {
        provider: null,
        models: available.filter((model) => {
          const text = [model.name, model.id, model.provider, providerLabel?.(model.provider)]
            .join(" ")
            .toLowerCase();
          return words.every((word) => text.includes(word));
        }),
      },
    ];
  }
  const groups = new Map<string, ModelInfo[]>();
  for (const model of available) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups].map(([provider, models]) => ({ provider, models }));
}

export function thinkingLevels(model?: ModelInfo): readonly ThinkingLevel[] {
  return model?.reasoning ? (model.supportedThinkingLevels ?? []) : [];
}

export function directModelChoice(model: ModelInfo, previous?: ModelChoice | null): ModelChoice {
  const levels = thinkingLevels(model);
  const level = previous?.thinkingLevel;
  const next =
    level && levels.includes(level) ? level : levels.length === 1 ? levels[0] : undefined;
  return { provider: model.provider, modelId: model.id, ...(next ? { thinkingLevel: next } : {}) };
}

type Point = { x: number; y: number };
type Rect = { left: number; right: number; top: number; bottom: number };

export function isPointInSafeTriangle(point: Point, anchor: Point, submenuRect: Rect) {
  const edge = anchor.x <= submenuRect.left ? submenuRect.left : submenuRect.right;
  if (edge === anchor.x) return false;
  const progress = (point.x - anchor.x) / (edge - anchor.x);
  return (
    progress >= 0 &&
    progress <= 1 &&
    point.y >= anchor.y + (submenuRect.top - anchor.y) * progress &&
    point.y <= anchor.y + (submenuRect.bottom - anchor.y) * progress
  );
}

type PickerFocus = { row: number; level: number | null };
type PickerCommand = { kind: "focus" | "select"; focus: PickerFocus };

export function pickerKey(
  key: string,
  focus: PickerFocus,
  rowCount: number,
  levelCount: number,
  selectedLevel = 0,
): PickerCommand | undefined {
  if (!rowCount) return;
  const { row, level } = focus;
  switch (key) {
    case "ArrowDown":
    case "ArrowUp": {
      const delta = key === "ArrowDown" ? 1 : -1;
      const wrap = (index: number, size: number) => (index + size) % size;
      return {
        kind: "focus",
        focus:
          level === null
            ? { row: row < 0 ? (delta > 0 ? 0 : rowCount - 1) : wrap(row + delta, rowCount), level }
            : { row, level: wrap(level + delta, levelCount) },
      };
    }
    case "ArrowRight":
      if (row >= 0 && level === null && levelCount >= 2)
        return { kind: "focus", focus: { row, level: selectedLevel } };
      return;
    case "ArrowLeft":
      if (level !== null) return { kind: "focus", focus: { row, level: null } };
      return;
    case "Enter":
      if (row >= 0) return { kind: "select", focus };
  }
}
