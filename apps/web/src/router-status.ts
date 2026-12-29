import type { LiveState } from "@eevee/protocol";
import { useEffect, useMemo, useState } from "react";
import type { LocaleKey } from "./i18n-core.ts";
import { failureLabels, livePhaseLabel } from "./run-feedback.ts";

export type RouterStatusKind =
  | "idle"
  | "waiting"
  | "thinking"
  | "generating"
  | "tools"
  | "compacting"
  | "background-compacting"
  | "retry"
  | "stopping";

export type RouterHeaderStatus = {
  kind: RouterStatusKind;
  label?: LocaleKey;
  detail?: LocaleKey;
  stoppable: boolean;
  stopping: boolean;
  retry?: { at: number; attempt?: number; error: string };
};

function phaseKind(label: LocaleKey): RouterStatusKind {
  if (label === "Compacting") return "compacting";
  if (label === "Generating") return "generating";
  if (label === "Thinking…") return "thinking";
  if (label === "Waiting for model") return "waiting";
  return "tools";
}

export function routerHeaderStatus({
  live,
  running = false,
  stopping = false,
}: {
  live?: LiveState;
  running?: boolean;
  stopping?: boolean;
}): RouterHeaderStatus {
  const compactions = live?.compactions ?? [];
  const blocking = compactions.some((task) => task.blocking);
  const manual = compactions.some((task) => task.trigger === "manual");
  const backgroundCompacting = compactions.some(
    (task) => !task.blocking && task.trigger !== "manual",
  );
  const hasRun = live ? live.run !== undefined : running;
  const manualRetry = compactions.find(
    (task) => task.retry && (task.blocking || task.trigger === "manual"),
  );
  const generationRetry = live?.generation?.retry;
  // root.abort skips background tasks and withdraws queued inputs, so background-only work is not stoppable.
  const stoppable = hasRun || blocking || manual || generationRetry !== undefined;
  const base = {
    label: undefined,
    detail: undefined,
    stoppable,
    stopping,
    retry: undefined,
  };

  if (stopping && stoppable) return { ...base, kind: "stopping", label: "Stopping…" };
  if (generationRetry) {
    return {
      ...base,
      kind: "retry",
      retry: {
        at: generationRetry.at,
        attempt: live?.generation?.attempt,
        error: generationRetry.error,
      },
    };
  }
  if (manualRetry?.retry) {
    return {
      ...base,
      kind: "retry",
      retry: {
        at: manualRetry.retry.at,
        attempt: manualRetry.attempt,
        error: manualRetry.retry.error,
      },
    };
  }
  if (blocking) {
    return { ...base, kind: "compacting", label: "Compacting" };
  }
  if (hasRun) {
    const label = livePhaseLabel(live);
    return {
      ...base,
      kind: phaseKind(label),
      label,
      detail: manual ? "Compacting" : backgroundCompacting ? "Compacting in background" : undefined,
    };
  }
  if (manual) return { ...base, kind: "compacting", label: "Compacting" };
  if (backgroundCompacting) {
    return {
      ...base,
      kind: "background-compacting",
      label: "Compacting in background",
    };
  }
  return { ...base, kind: "idle" };
}

const NON_SMOOTH_PHASES = new Set<LocaleKey>([
  "Compacting",
  "Compacting in background",
  "Stopping…",
]);

export function shouldHoldPresence(from?: LocaleKey, to?: LocaleKey): boolean {
  return Boolean(from && to && !NON_SMOOTH_PHASES.has(from) && !NON_SMOOTH_PHASES.has(to));
}

export function staticStatusLabel(status: RouterHeaderStatus): LocaleKey | undefined {
  return status.retry ? failureLabels(undefined, status.retry.error)[0] : status.label;
}

const PRESENCE_MIN_MS = 1200;

export function useStableRouterPresence(status: RouterHeaderStatus) {
  const { kind, label, detail, retry } = status;
  const retryAt = retry?.at;
  const retryAttempt = retry?.attempt;
  const retryError = retry?.error;
  const presence = useMemo(
    () => ({
      kind,
      label,
      detail,
      retry:
        retryAt !== undefined && retryError !== undefined
          ? { at: retryAt, attempt: retryAttempt, error: retryError }
          : undefined,
    }),
    [kind, label, detail, retryAt, retryAttempt, retryError],
  );
  const [shown, setShown] = useState({ value: presence, shownAt: Date.now() });
  if (shown.value !== presence && !shouldHoldPresence(shown.value.label, label)) {
    setShown({ value: presence, shownAt: Date.now() });
  }
  useEffect(() => {
    if (shown.value === presence) return;
    const delay = Math.max(0, PRESENCE_MIN_MS - (Date.now() - shown.shownAt));
    const timer = window.setTimeout(
      () => setShown({ value: presence, shownAt: Date.now() }),
      delay,
    );
    return () => window.clearTimeout(timer);
  }, [presence, shown]);
  return shown.value;
}

export function composerWorkControls({
  stoppable,
  stopping,
  sendBusy,
  hasContent,
}: {
  stoppable: boolean;
  stopping: boolean;
  sendBusy: boolean;
  hasContent: boolean;
}): {
  stop: "primary" | "secondary" | undefined;
  stopDisabled: boolean;
} {
  return {
    stop: !stoppable ? undefined : hasContent ? "secondary" : "primary",
    stopDisabled: stopping || sendBusy,
  };
}
