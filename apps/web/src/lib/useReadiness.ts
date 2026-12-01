import type { ReadinessReport } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";

export type ReadinessState = {
  readonly report: ReadinessReport | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
};

export function useReadiness(enabled: boolean): ReadinessState {
  const [report, setReport] = useState<ReadinessReport | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.ready();
      setReport(next);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setReport(undefined);
      setError(undefined);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void api
      .ready(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setReport(next);
          setError(undefined);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [enabled]);

  return { report, loading, error, refresh };
}
