export type SyncStatus = "idle" | "saving" | "saved" | "error";

export type SerialSaverOptions<TPatch, TResult> = {
  readonly merge: (prev: TPatch, next: TPatch) => TPatch;
  readonly save: (patch: TPatch) => Promise<TResult>;
  readonly onSuccess?: (result: TResult, patch: TPatch) => void;
  readonly onError?: (error: unknown, patch: TPatch) => void;
  readonly onStatusChange?: (status: SyncStatus) => void;
  readonly savedResetMs?: number;
};

export type SerialSaver<TPatch> = {
  readonly enqueue: (patch: TPatch) => void;
  readonly schedule: (patch: TPatch, delayMs: number) => void;
  readonly flush: () => Promise<void>;
  readonly cancel: () => void;
  readonly hasPending: () => boolean;
};

export function createSerialSaver<TPatch, TResult = void>(
  options: SerialSaverOptions<TPatch, TResult>,
): SerialSaver<TPatch> {
  const { merge, save, onSuccess, onError, onStatusChange, savedResetMs = 1600 } = options;

  let debounced: TPatch | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let queued: TPatch | undefined;
  let inFlight: Promise<void> | undefined;
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  let status: SyncStatus = "idle";
  let cancelled = false;

  const setStatus = (next: SyncStatus) => {
    if (status === next) return;
    status = next;
    onStatusChange?.(next);
  };

  const clearSavedTimer = () => {
    if (savedTimer !== undefined) {
      clearTimeout(savedTimer);
      savedTimer = undefined;
    }
  };

  const clearDebounceTimer = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  };

  const mergeIntoQueued = (patch: TPatch) => {
    queued = queued === undefined ? patch : merge(queued, patch);
  };

  const drain = (): Promise<void> => {
    if (inFlight) return inFlight;

    inFlight = (async () => {
      while (queued !== undefined && !cancelled) {
        const batch = queued;
        queued = undefined;
        clearSavedTimer();
        setStatus("saving");
        try {
          const result = await save(batch);
          if (cancelled) return;
          onSuccess?.(result, batch);
          if (queued === undefined && debounced === undefined) {
            setStatus("saved");
            if (savedResetMs > 0) {
              savedTimer = setTimeout(() => {
                savedTimer = undefined;
                if (!cancelled && queued === undefined && debounced === undefined) {
                  setStatus("idle");
                }
              }, savedResetMs);
            }
          }
        } catch (err) {
          if (cancelled) return;
          setStatus("error");
          onError?.(err, batch);
        }
      }
    })().finally(() => {
      inFlight = undefined;
      if (!cancelled && queued !== undefined) {
        void drain();
      }
    });

    return inFlight;
  };

  const enqueue = (patch: TPatch) => {
    cancelled = false;
    if (debounced !== undefined) {
      clearDebounceTimer();
      mergeIntoQueued(debounced);
      debounced = undefined;
    }
    mergeIntoQueued(patch);
    void drain();
  };

  const schedule = (patch: TPatch, delayMs: number) => {
    cancelled = false;
    clearSavedTimer();
    debounced = debounced === undefined ? patch : merge(debounced, patch);
    clearDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (cancelled || debounced === undefined) return;
      const batch = debounced;
      debounced = undefined;
      mergeIntoQueued(batch);
      void drain();
    }, delayMs);
  };

  const flush = async (): Promise<void> => {
    clearDebounceTimer();
    if (debounced !== undefined) {
      const batch = debounced;
      debounced = undefined;
      mergeIntoQueued(batch);
    }
    while (inFlight || queued !== undefined) {
      await (inFlight ?? drain());
    }
  };

  const cancel = () => {
    cancelled = true;
    clearDebounceTimer();
    clearSavedTimer();
    debounced = undefined;
    queued = undefined;
  };

  const hasPending = () =>
    debounced !== undefined || queued !== undefined || inFlight !== undefined;

  return { enqueue, schedule, flush, cancel, hasPending };
}
