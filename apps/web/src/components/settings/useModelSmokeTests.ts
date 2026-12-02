import type { SmokeTestModelRequest, SmokeTestModelResponse } from "@eevee/protocol";
import { useCallback, useState } from "react";
import { api } from "../../lib/api.ts";
import { useKeyedAbortableAsync } from "../../lib/useAbortableAsync.ts";

export type ModelSmokeState = {
  readonly loading: boolean;
  readonly request?: SmokeTestModelRequest;
  readonly result?: SmokeTestModelResponse;
  readonly error?: string;
};

export function modelSmokeKey(providerId: string, modelId: string): string {
  return `${providerId}\0${modelId}`;
}

export type UseModelSmokeTestsResult = {
  readonly tests: Readonly<Record<string, ModelSmokeState>>;
  readonly runTest: (
    providerId: string,
    modelId: string,
    req?: SmokeTestModelRequest,
    key?: string,
  ) => Promise<void>;
  readonly cancelTest: (key: string) => void;
  readonly reset: () => void;
};

export function useModelSmokeTests(): UseModelSmokeTestsResult {
  const [tests, setTests] = useState<Record<string, ModelSmokeState>>({});
  const { run, abort, abortAll } = useKeyedAbortableAsync();

  const runTest = useCallback(
    async (
      providerId: string,
      modelId: string,
      req?: SmokeTestModelRequest,
      key?: string,
    ): Promise<void> => {
      const resolvedKey = key ?? modelSmokeKey(providerId, modelId);
      const request = req ?? {};
      setTests((prev) => ({ ...prev, [resolvedKey]: { loading: true, request } }));
      try {
        const result = await run(resolvedKey, (signal) =>
          api.testProviderModel(providerId, modelId, request, signal),
        );
        if (result === undefined) return;
        setTests((prev) => ({
          ...prev,
          [resolvedKey]: { loading: false, request, result },
        }));
      } catch (err) {
        setTests((prev) => ({
          ...prev,
          [resolvedKey]: {
            loading: false,
            request,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [run],
  );

  const cancelTest = useCallback(
    (key: string) => {
      abort(key);
      setTests((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    },
    [abort],
  );

  const reset = useCallback(() => {
    abortAll();
    setTests({});
  }, [abortAll]);

  return { tests, runTest, cancelTest, reset };
}
