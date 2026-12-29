import type { ProjectId } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { useLabels } from "./labels.ts";
import { historyFor, tabTitle } from "./tabs.ts";

const idle = () => () => {};
export function useReopenTitle(projectId?: ProjectId): string | undefined {
  const history = projectId && historyFor(projectId);
  const closed = useSyncExternalStore(
    history?.subscribe ?? idle,
    () => history?.snapshot().closed[0],
  );
  const labels = useLabels();
  return closed && tabTitle(closed, labels);
}
