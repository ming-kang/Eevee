import { sanitizeOutput } from "@earendil-works/chord/output";
import type { ModelAuth } from "@earendil-works/pi-ai";

export function extractAuthSecrets(auth: ModelAuth | undefined): string[] {
  if (!auth) return [];
  return [
    auth.apiKey,
    ...Object.values(auth.headers ?? {}).filter((value) => typeof value === "string"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

export function redactSecrets(
  message: string,
  secrets: readonly string[],
  maxLength?: number,
): string {
  let sanitized = sanitizeOutput(message);
  for (const secret of secrets) {
    if (secret) sanitized = sanitized.split(secret).join("[redacted]");
  }
  return maxLength === undefined ? sanitized : sanitized.slice(0, maxLength);
}

export function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function withAbortTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fn: (context: { readonly signal: AbortSignal; readonly timedOut: () => boolean }) => Promise<T>,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    externalSignal === undefined ? timeoutSignal : AbortSignal.any([externalSignal, timeoutSignal]);
  return fn({ signal, timedOut: () => timeoutSignal.aborted });
}
