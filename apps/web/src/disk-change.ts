import { useEffect, useEffectEvent, useRef } from "react";
import { workspaceFetch } from "./api.ts";

type DiskState = number | "missing";

export async function readDiskState(
  url: string,
  signal: AbortSignal,
  fetcher: typeof fetch = workspaceFetch,
): Promise<DiskState | undefined> {
  const response = await fetcher(url, {
    signal,
    cache: "no-store",
    headers: { Range: "bytes=0-0" },
  });
  if (response.status === 404) {
    const problem: { code?: string } | undefined = await response.json().catch(() => undefined);
    return problem?.code === "workspace_not_found" ? undefined : "missing";
  }
  await response.body?.cancel();
  const mtime = response.headers.get("X-File-Mtime");
  return mtime === null ? undefined : Number(mtime);
}

export function useDiskChange({
  url,
  known,
  loading,
  active,
  pulse,
  changed,
}: {
  url: string;
  known: DiskState | undefined;
  loading: boolean;
  active: boolean;
  pulse: number;
  changed: () => void;
}) {
  const seen = useRef<DiskState>(undefined);
  useEffect(() => {
    if (known !== undefined) seen.current = known;
  }, [known]);
  const busy = useRef(loading);
  busy.current = loading;
  const report = useEffectEvent(changed);
  useEffect(() => {
    void pulse;
    if (!active || busy.current) return;
    const controller = new AbortController();
    readDiskState(url, controller.signal).then(
      (state) => {
        if (state === undefined || controller.signal.aborted) return;
        const previous = seen.current;
        seen.current = state;
        if (previous !== undefined && previous !== state) report();
      },
      () => {},
    );
    return () => controller.abort();
  }, [url, active, pulse]);
}
