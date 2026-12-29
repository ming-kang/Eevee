import { useEffect, useEffectEvent, useReducer, useState } from "react";

type Result<T> = { key: string; data?: T; error?: unknown; loading: boolean };

export function useQuery<T>(
  key: string,
  active: boolean,
  load: (signal: AbortSignal) => Promise<T>,
) {
  const [revision, refresh] = useReducer((count: number) => count + 1, 0);
  const [result, setResult] = useState<Result<T>>();
  const request = useEffectEvent(load);
  useEffect(() => {
    void revision;
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    setResult((previous) => ({
      key,
      loading: true,
      data: previous?.key === key ? previous.data : undefined,
    }));
    void request(signal).then(
      (data) => {
        if (!signal.aborted) setResult({ key, data, loading: false });
      },
      (error) => {
        if (!signal.aborted) setResult({ key, error, loading: false });
      },
    );
    return () => controller.abort();
  }, [key, active, revision]);
  const current = result?.key === key ? result : undefined;
  return {
    loading: current?.loading ?? active,
    data: current?.data,
    error: current?.error,
    refresh,
  };
}
