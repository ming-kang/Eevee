import { useCallback, useEffect, useRef, useState } from "react";
import { createSerialSaver, type SerialSaver, type SyncStatus } from "./auto-save.ts";

export type SerialSaverCallbackMeta = {
  readonly mounted: boolean;
  readonly active: boolean;
  readonly hasPending: boolean;
};

export type UseSerialSaverOptions<TPatch, TResult = void> = {
  readonly merge?: (prev: TPatch, next: TPatch) => TPatch;
  readonly save: (patch: TPatch) => Promise<TResult>;
  readonly onSuccess?: (result: TResult, patch: TPatch, meta: SerialSaverCallbackMeta) => void;
  readonly onError?: (error: unknown, patch: TPatch, meta: SerialSaverCallbackMeta) => void;
  readonly onUnmount?: "flush" | "cancel";
  readonly resetKey?: string | number;
  readonly savedResetMs?: number;
};

export type UseSerialSaverResult<TPatch> = {
  readonly syncStatus: SyncStatus;
  readonly resetStatus: () => void;
  readonly enqueue: (patch: TPatch) => void;
  readonly schedule: (patch: TPatch, delayMs: number) => void;
  readonly flush: () => Promise<void>;
  readonly cancel: () => void;
  readonly hasPending: () => boolean;
};

function replacePatch<TPatch>(_prev: TPatch, next: TPatch): TPatch {
  return next;
}

export function useSerialSaver<TPatch, TResult = void>(
  options: UseSerialSaverOptions<TPatch, TResult>,
): UseSerialSaverResult<TPatch> {
  const { onUnmount = "cancel", resetKey, savedResetMs } = options;
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");

  const mountedRef = useRef(true);
  const latestOptionsRef = useRef(options);
  latestOptionsRef.current = options;

  const activeInstanceRef = useRef<{
    readonly resetKey: string | number | undefined;
    readonly saver: SerialSaver<TPatch>;
    readonly callbacksBox: { current: UseSerialSaverOptions<TPatch, TResult> };
  } | null>(null);

  if (activeInstanceRef.current && activeInstanceRef.current.resetKey === resetKey) {
    activeInstanceRef.current.callbacksBox.current = options;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setSyncStatus("idle");

    const callbacksBox = { current: latestOptionsRef.current };
    const saver = createSerialSaver<TPatch, TResult>({
      merge: (prev, next) => (callbacksBox.current.merge ?? replacePatch)(prev, next),
      save: (patch) => callbacksBox.current.save(patch),
      onSuccess: (result, patch) => {
        callbacksBox.current.onSuccess?.(result, patch, {
          mounted: mountedRef.current,
          active,
          hasPending: saver.hasPending(),
        });
      },
      onError: (err, patch) => {
        callbacksBox.current.onError?.(err, patch, {
          mounted: mountedRef.current,
          active,
          hasPending: saver.hasPending(),
        });
      },
      onStatusChange: (next) => {
        if (active && mountedRef.current) {
          setSyncStatus(next);
        }
      },
      ...(savedResetMs !== undefined ? { savedResetMs } : {}),
    });

    const instance = { resetKey, saver, callbacksBox };
    activeInstanceRef.current = instance;

    return () => {
      active = false;
      if (activeInstanceRef.current === instance) {
        activeInstanceRef.current = null;
      }
      if (onUnmount === "flush") {
        void saver.flush();
      } else {
        saver.cancel();
      }
    };
  }, [resetKey, onUnmount, savedResetMs]);

  const enqueue = useCallback((patch: TPatch) => {
    activeInstanceRef.current?.saver.enqueue(patch);
  }, []);

  const schedule = useCallback((patch: TPatch, delayMs: number) => {
    activeInstanceRef.current?.saver.schedule(patch, delayMs);
  }, []);

  const flush = useCallback(async () => {
    await activeInstanceRef.current?.saver.flush();
  }, []);

  const cancel = useCallback(() => {
    activeInstanceRef.current?.saver.cancel();
  }, []);

  const hasPending = useCallback(() => activeInstanceRef.current?.saver.hasPending() ?? false, []);

  const resetStatus = useCallback(() => {
    setSyncStatus("idle");
  }, []);

  return {
    syncStatus,
    resetStatus,
    enqueue,
    schedule,
    flush,
    cancel,
    hasPending,
  };
}
