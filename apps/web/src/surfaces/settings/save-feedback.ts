import { errorDetail } from "../../lib/errors.ts";
import type { ToastInput } from "../../ui/toast.tsx";

export function saveFeedbackKey(editorId: number, key: string) {
  return `settings-save:${editorId}:${key}`;
}

export type EditorEdit<T> = { base: T; value: T; busy: boolean; error?: unknown };

type SaveFeedbackLabels = { saveFailed: string; retry: string };

export function createSaveFeedback(io: {
  push: (input: ToastInput) => void;
  dismiss: (key: string) => void;
}) {
  const inlineCounts = new Map<string, number>();

  return {
    begin(key: string) {
      io.dismiss(key);
    },
    failed(key: string, error: unknown, labels: SaveFeedbackLabels, onRetry: () => void) {
      if ((inlineCounts.get(key) ?? 0) > 0) {
        io.dismiss(key);
        return;
      }
      io.push({
        key,
        title: labels.saveFailed,
        detail: errorDetail(error),
        tone: "error",
        durationMs: 0,
        action: { label: labels.retry, run: onRetry },
      });
    },
    succeeded(key: string, title: string) {
      io.push({ key, title, tone: "success" });
    },
    cleared(key: string) {
      io.dismiss(key);
    },
    mountInline(key: string) {
      inlineCounts.set(key, (inlineCounts.get(key) ?? 0) + 1);
      io.dismiss(key);
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        const count = (inlineCounts.get(key) ?? 1) - 1;
        if (count <= 0) inlineCounts.delete(key);
        else inlineCounts.set(key, count);
      };
    },
  };
}

type SaveAttemptDeps<T> = {
  get: () => EditorEdit<T> | undefined;
  publish: (edit?: EditorEdit<T>) => void;
  feedback: ReturnType<typeof createSaveFeedback>;
  feedbackKey: string;
  labels: SaveFeedbackLabels;
  savedTitle: string;
  refresh: () => void;
};

export async function runSaveAttempt<T>(
  deps: SaveAttemptDeps<T>,
  commit: () => Promise<void>,
  expected: EditorEdit<T> | undefined,
): Promise<boolean> {
  const current = expected;
  if (!current || current.busy || deps.get() !== current) return false;
  const saving = { ...current, busy: true, error: undefined };
  deps.publish(saving);
  deps.feedback.begin(deps.feedbackKey);
  try {
    await commit();
    if (deps.get() !== saving) return false;
    deps.publish(undefined);
    deps.refresh();
    deps.feedback.succeeded(deps.feedbackKey, deps.savedTitle);
    return true;
  } catch (error) {
    if (deps.get() !== saving) return false;
    const failed: EditorEdit<T> = { ...current, error };
    deps.publish(failed);
    deps.feedback.failed(deps.feedbackKey, error, deps.labels, () => {
      void runSaveAttempt(deps, commit, failed);
    });
    return false;
  }
}
