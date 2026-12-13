import type { InputMode } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export type SubmissionRequest = { requestId: string; fingerprint: string };
export type MessageSendOptions = {
  readonly mode?: InputMode;
  readonly request?: SubmissionRequest;
};
export type MessageReceipt = SubmissionRequest & { createdAt: number };

const LIMIT = 200;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function retainReceipts<T extends MessageReceipt>(
  previous: readonly T[] | undefined,
  next: T,
): T[] {
  const cutoff = next.createdAt - TTL_MS;
  const kept = previous?.filter((item) => item.createdAt >= cutoff) ?? [];
  kept.push(next);
  return kept.slice(-LIMIT);
}

export function assertFingerprint(receipt: SubmissionRequest, fingerprint: string): void {
  if (receipt.fingerprint !== fingerprint) {
    throw new ProjectError(
      "idempotency_mismatch",
      `Request ID ${receipt.requestId} was already used for a different message.`,
    );
  }
}

export function wasSubmitted(
  receipts: readonly MessageReceipt[] | undefined,
  request: SubmissionRequest,
): boolean {
  const receipt = receipts?.find((item) => item.requestId === request.requestId);
  if (!receipt) return false;
  assertFingerprint(receipt, request.fingerprint);
  return true;
}
