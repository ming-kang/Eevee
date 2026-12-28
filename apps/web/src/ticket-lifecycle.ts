import type { TicketMutationRequest } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";

export function ticketMutationRequest(
  revision: number,
  requestId: string = crypto.randomUUID(),
): TicketMutationRequest {
  return { revision, requestId };
}

export function isRevisionConflict(error: unknown): boolean {
  return isApiError(error, "revision_conflict");
}

export class TicketMutationAttempts {
  readonly #requestIds = new Map<string, string>();
  readonly #createRequestId: () => string;

  constructor(createRequestId: () => string = () => crypto.randomUUID()) {
    this.#createRequestId = createRequestId;
  }

  for(ticketId: string, revision: number): TicketMutationRequest {
    const key = `${ticketId}:${revision}`;
    const cached = this.#requestIds.get(key);
    if (cached !== undefined) return { revision, requestId: cached };
    const requestId = this.#createRequestId();
    this.#requestIds.clear();
    this.#requestIds.set(key, requestId);
    return { revision, requestId };
  }

  forget(ticketId: string, revision: number): void {
    this.#requestIds.delete(`${ticketId}:${revision}`);
  }
}
