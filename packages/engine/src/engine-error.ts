import { ConversationBusy, StorageRequestError } from "@earendil-works/pi-durable";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { ModelsConfigError } from "@eevee/agent/models";
import { ProjectError, type ProjectErrorCode } from "@eevee/core";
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
};

export class EngineError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly #rawMessage: string;

  constructor(
    status: number,
    code: string,
    message: string,
    detailOrOptions?: string | EngineErrorOptions,
  ) {
    const detail = typeof detailOrOptions === "string" ? detailOrOptions : detailOrOptions?.detail;
    const retryable = typeof detailOrOptions === "string" ? undefined : detailOrOptions?.retryable;
    super(detail ? `${message}: ${detail}` : message);
    this.name = "EngineError";
    this.status = status;
    this.code = code;
    this.#rawMessage = message;
    if (retryable !== undefined) this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
  }

  toApiError(): ApiError {
    return {
      code: this.code,
      message: this.#rawMessage,
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}

const PROJECT_ERROR_HTTP: Record<ProjectErrorCode, readonly [status: number, code: string]> = {
  not_ready: [412, "not_ready"],
  invalid_action: [409, "invalid_action"],
  revision_conflict: [409, "revision_conflict"],
  ticket_not_found: [404, "ticket_not_found"],
  ticket_ambiguous: [400, "ticket_ambiguous"],
  invalid_ticket: [400, "invalid_request"],
  invalid_todo: [400, "invalid_request"],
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
    });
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
