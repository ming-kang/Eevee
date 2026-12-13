import { ConversationBusy, StorageRequestError } from "@earendil-works/pi-durable";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { ModelsConfigError } from "@eevee/agent/models";
import { ProjectError, type ProjectErrorCode } from "@eevee/core";
import { MemoryQueryError } from "@eevee/memory";
import {
  type ApiError,
  formatValidationErrors,
  SchemaValidationError,
  validateWithSchema,
} from "@eevee/protocol";

export class StoreValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreValidationError";
  }
}

export type EngineErrorOptions = {
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly currentRevision?: number;
  readonly current?: unknown;
};

export class EngineError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly currentRevision?: number;
  readonly current?: unknown;
  readonly #rawMessage: string;

  constructor(
    status: number,
    code: string,
    message: string,
    detailOrOptions?: string | EngineErrorOptions,
  ) {
    const detail = typeof detailOrOptions === "string" ? detailOrOptions : detailOrOptions?.detail;
    const options = typeof detailOrOptions === "string" ? undefined : detailOrOptions;
    const retryable = options?.retryable;
    super(detail ? `${message}: ${detail}` : message);
    this.name = "EngineError";
    this.status = status;
    this.code = code;
    this.#rawMessage = message;
    if (retryable !== undefined) this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
    if (options?.currentRevision !== undefined) this.currentRevision = options.currentRevision;
    if (options?.current !== undefined) this.current = options.current;
  }

  toApiError(): ApiError {
    return {
      code: this.code,
      message: this.#rawMessage,
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.currentRevision === undefined ? {} : { currentRevision: this.currentRevision }),
      ...(this.current === undefined ? {} : { current: this.current }),
    };
  }
}

const PROJECT_ERROR_HTTP: Record<ProjectErrorCode, readonly [status: number, code: string]> = {
  not_ready: [412, "not_ready"],
  invalid_action: [409, "invalid_action"],
  today_node_not_found: [404, "today_node_not_found"],
  ticket_not_found: [404, "ticket_not_found"],
  ticket_busy: [409, "ticket_busy"],
  not_ticket_worker: [409, "not_ticket_worker"],
  invalid_profile: [400, "invalid_request"],
  invalid_model: [400, "invalid_request"],
  invalid_message: [400, "invalid_request"],
  inbox_not_found: [404, "inbox_not_found"],
  inbox_closed: [409, "inbox_closed"],
  invalid_answer: [400, "invalid_request"],
  task_not_found: [404, "task_not_found"],
  task_ambiguous: [400, "task_ambiguous"],
  task_not_running: [409, "task_not_running"],
  log_unavailable: [410, "log_unavailable"],
  revision_conflict: [409, "conflict"],
  idempotency_mismatch: [422, "idempotency_mismatch"],
};

export function toEngineError(error: unknown): unknown {
  if (error instanceof StoreValidationError) {
    return new EngineError(400, "invalid_request", error.message);
  }
  if (error instanceof ModelsConfigError) {
    return new EngineError(400, "invalid_request", error.message);
  }
  if (error instanceof ProjectError) {
    const [status, code] = PROJECT_ERROR_HTTP[error.code];
    return new EngineError(status, code, error.message, {
      ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.currentRevision === undefined ? {} : { currentRevision: error.currentRevision }),
      ...(error.current === undefined ? {} : { current: error.current }),
    });
  }
  if (error instanceof MemoryQueryError) {
    if (error.code === "not_ready")
      return new EngineError(503, "memory_not_ready", error.message, { retryable: true });
    return error.code === "not_found"
      ? new EngineError(404, "memory_not_found", error.message)
      : new EngineError(400, "invalid_request", error.message);
  }
  if (error instanceof ConversationBusy) {
    return new EngineError(409, "conversation_busy", error.message);
  }
  if (error instanceof StorageRequestError) {
    return new EngineError(400, "invalid_query", error.message);
  }
  if (error instanceof SchemaValidationError) {
    return new EngineError(400, "invalid_request", error.message);
  }
  if (error instanceof RangeError) {
    return new EngineError(400, "invalid_request", error.message);
  }
  return error;
}

export function parseQueryParams<S extends Schema>(schema: S, value: unknown): Static<S> {
  const checked = validateWithSchema(schema, value);
  if (!checked.ok) {
    throw new EngineError(
      400,
      "invalid_query",
      `Invalid query parameters: ${formatValidationErrors(checked.errors)}`,
    );
  }
  return checked.value;
}

export function guardSync<TArgs extends readonly unknown[], TResult>(
  assertOpen: () => void,
  fn: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  return (...args) => {
    assertOpen();
    return fn(...args);
  };
}

export function guardAsync<TArgs extends readonly unknown[], TResult>(
  assertOpen: () => void,
  fn: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  return async (...args) => {
    assertOpen();
    return fn(...args);
  };
}
