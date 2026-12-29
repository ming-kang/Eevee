import type {
  CompactConversationRequest,
  CompactConversationResponse,
  ProjectId,
} from "@eevee/protocol";
import { EeveeConnectionError } from "@eevee/protocol/client";
import { useCallback, useSyncExternalStore } from "react";
import { api } from "./api.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";
import { showToast } from "./toast.ts";

export type CompactFailure = {
  kind: "failed" | "unconfirmed";
  request: CompactConversationRequest;
  text: string;
  problem?: Problem;
};

export type CompactAttemptState = {
  pending: boolean;
  failure?: CompactFailure;
};

const IDLE_STATE: CompactAttemptState = { pending: false };

export function compactRetryAllowed(state: CompactAttemptState, compactionActive: boolean) {
  return state.failure !== undefined && !state.pending && !compactionActive;
}

export function canSubmitCompact(state: CompactAttemptState) {
  return !state.pending && !state.failure;
}

export function compactBlockedTitleKey(
  state: CompactAttemptState,
  compactionActive: boolean,
): LocaleKey {
  if (state.pending || compactionActive) return "Compacting";
  return state.failure?.kind === "unconfirmed"
    ? "Compaction not confirmed."
    : "Couldn’t compact the context. Try again.";
}

export function createCompactAttempts(
  sendCompact: (
    projectId: ProjectId,
    request: CompactConversationRequest,
  ) => Promise<CompactConversationResponse>,
  notify: (key: LocaleKey) => void,
) {
  const states = new Map<ProjectId, CompactAttemptState>();
  const listeners = new Map<ProjectId, Set<() => void>>();

  function get(projectId: ProjectId): CompactAttemptState {
    return states.get(projectId) ?? IDLE_STATE;
  }

  function update(projectId: ProjectId, next: CompactAttemptState) {
    states.set(projectId, next);
    for (const listener of listeners.get(projectId) ?? []) listener();
  }

  function subscribe(projectId: ProjectId, listener: () => void) {
    let set = listeners.get(projectId);
    if (!set) {
      set = new Set();
      listeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(projectId);
    };
  }

  function run(
    projectId: ProjectId,
    request: CompactConversationRequest,
    text: string,
  ): Promise<void> | undefined {
    const current = get(projectId);
    if (current.pending || current.failure) return undefined;
    update(projectId, { pending: true });
    return execute(projectId, request, text);
  }

  function retry(projectId: ProjectId, compactionActive: boolean): Promise<void> | undefined {
    const current = get(projectId);
    if (!current.failure || !compactRetryAllowed(current, compactionActive)) return undefined;
    const { request, text } = current.failure;
    update(projectId, { pending: true, failure: current.failure });
    return execute(projectId, request, text);
  }

  async function execute(
    projectId: ProjectId,
    request: CompactConversationRequest,
    text: string,
  ): Promise<void> {
    try {
      const result = await sendCompact(projectId, request);
      if (result.compacted) {
        update(projectId, IDLE_STATE);
        notify("Context compacted");
      } else if (result.reason === "too_short") {
        update(projectId, IDLE_STATE);
        notify("There is too little conversation to compact.");
      } else if (result.reason === "stopped") {
        update(projectId, IDLE_STATE);
        notify("Compaction was stopped.");
      } else {
        update(projectId, {
          pending: false,
          failure: { kind: "failed", request, text },
        });
      }
    } catch (error) {
      update(projectId, {
        pending: false,
        failure: {
          kind: error instanceof EeveeConnectionError ? "unconfirmed" : "failed",
          request,
          text,
          problem: toProblem(error),
        },
      });
    }
  }

  function dismiss(projectId: ProjectId) {
    const current = get(projectId);
    if (!current.failure) return;
    update(projectId, { pending: current.pending, failure: undefined });
  }

  return { get, subscribe, run, retry, dismiss };
}

const compactAttempts = createCompactAttempts(
  (projectId, request) => api.compactRouter(projectId, request),
  (key) => showToast(key),
);

export function runCompactAttempt(
  projectId: ProjectId,
  request: CompactConversationRequest,
  text: string,
) {
  return compactAttempts.run(projectId, request, text);
}

export function retryCompactAttempt(projectId: ProjectId, compactionActive: boolean) {
  return compactAttempts.retry(projectId, compactionActive);
}

export function dismissCompactAttempt(projectId: ProjectId) {
  compactAttempts.dismiss(projectId);
}

export function useCompactAttempt(projectId: ProjectId): CompactAttemptState {
  const subscribe = useCallback(
    (listener: () => void) => compactAttempts.subscribe(projectId, listener),
    [projectId],
  );
  const getSnapshot = useCallback(() => compactAttempts.get(projectId), [projectId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
