import { ConversationBusy, StorageRequestError } from "@earendil-works/pi-durable";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { errorMessage } from "@eevee/agent";
import { ModelsConfigError } from "@eevee/agent/models";
import {
  type ApiErrorCode,
  CodedError,
  formatValidationErrors,
  SchemaValidationError,
  validateWithSchema,
} from "@eevee/protocol";

export class EngineError<C extends ApiErrorCode = ApiErrorCode> extends CodedError<C> {
  override readonly name = "EngineError";
}

export function unknownProvider(provider: string): EngineError {
  return new EngineError("provider_not_found", `Unknown provider ${provider}`, {
    params: { provider },
  });
}

export function authInProgress(provider: string): EngineError {
  return new EngineError(
    "auth_in_progress",
    `Authentication is already in progress for ${provider}`,
    { params: { provider } },
  );
}

export function toCodedError(error: unknown): CodedError {
  if (error instanceof CodedError) return error;
  if (error instanceof ModelsConfigError) {
    return new EngineError(
      "models_config_invalid",
      `Invalid models configuration: ${error.message}`,
      {
        detail: error.message,
      },
    );
  }
  if (error instanceof ConversationBusy) return new EngineError("router_busy", error.message);
  if (
    error instanceof StorageRequestError ||
    error instanceof SchemaValidationError ||
    error instanceof RangeError
  ) {
    return new EngineError("invalid_request", error.message);
  }
  return new EngineError("internal_error", errorMessage(error) || "Internal error");
}

export function parseQueryParams<S extends Schema>(schema: S, value: unknown): Static<S> {
  const checked = validateWithSchema(schema, value);
  if (!checked.ok) {
    throw new EngineError(
      "invalid_request",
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
