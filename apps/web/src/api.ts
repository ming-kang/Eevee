import { EeveeClient } from "@eevee/protocol/client";
import { useEffect, useState } from "react";

export const api = new EeveeClient({ baseUrl: "" });
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function useQuery<T>(load: (signal: AbortSignal) => Promise<T>, revision = 0) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly requests a reload.
  useEffect(() => {
    const controller = new AbortController();
    setResult({});
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ data });
      },
      (error) => {
        if (!controller.signal.aborted) setResult({ error: errorMessage(error) });
      },
    );
    return () => controller.abort();
  }, [load, revision]);
  return result;
}

export function useStream<T>(
  connect: (signal: AbortSignal) => AsyncIterable<T>,
  receive: (event: T) => boolean | undefined,
) {
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function run() {
      try {
        for await (const event of connect(controller.signal)) {
          if (controller.signal.aborted) return;
          setError("");
          if (receive(event)) return;
        }
        if (!controller.signal.aborted) setError("Disconnected. Reconnecting…");
      } catch (error) {
        if (!controller.signal.aborted) setError(errorMessage(error));
      }
      if (!controller.signal.aborted) retry = setTimeout(run, 2000);
    }
    void run();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [connect, receive]);
  return error;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}
