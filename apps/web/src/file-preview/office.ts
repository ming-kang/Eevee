import { PreviewLimit } from "./limits.ts";
import type { Sheet } from "./tables.ts";

export type OfficeJob = { kind: "word" | "excel"; bytes: ArrayBuffer };
export type OfficeResult = { word: string } | { sheets: Sheet[] };
type Reply = OfficeResult | { error: string; complex: boolean };

export async function readOffice(job: OfficeJob, signal: AbortSignal): Promise<OfficeResult> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./office-worker.ts", import.meta.url), { type: "module" });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  try {
    return await new Promise<OfficeResult>((resolve, reject) => {
      deadline.onabort = () => reject(deadline.reason);
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ("error" in data)
          reject(data.complex ? new PreviewLimit("complex") : new Error(data.error));
        else resolve(data);
      };
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(job, [job.bytes]);
    });
  } finally {
    deadline.onabort = null;
    worker.terminate();
  }
}
