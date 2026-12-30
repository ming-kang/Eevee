import type { AgentRef, BackgroundTaskId, ProjectId, TaskOutputSlice } from "@eevee/protocol";
import { agentKey } from "../../store/shared.ts";
import type { Filters } from "./TaskHeading.tsx";
import { PAGE_SIZE } from "./task-view.ts";

type Position = {
  filters: Filters;
  limit: number;
  scroll: number;
  focus?: BackgroundTaskId;
};
export type Reading = {
  filter?: string;
  page?: TaskOutputSlice;
  paused?: TaskOutputSlice;
  top: number;
  left: number;
};

function memory<T>(create: () => T) {
  const entries = new Map<string, T>();
  return (key: string) => {
    const value = entries.get(key) ?? create();
    entries.delete(key);
    entries.set(key, value);
    for (const oldest of entries.keys()) {
      if (entries.size <= 24) break;
      entries.delete(oldest);
    }
    return value;
  };
}

export function scopeKey(projectId: ProjectId, owner?: AgentRef) {
  return owner ? agentKey(projectId, owner) : projectId;
}
export const listPosition = memory<Position>(() => ({
  filters: { finished: false, reason: "all", query: "" },
  limit: PAGE_SIZE,
  scroll: 0,
}));
export const readingPosition = memory<Reading>(() => ({ top: 0, left: 0 }));
