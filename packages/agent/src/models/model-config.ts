import type { ValidationError } from "@earendil-works/pi-schema";
import {
  type CompatConfig,
  type ModelEntryConfig,
  type ModelOverrideConfig,
  type ModelsConfig,
  ModelsConfigInputSchema,
  type ProviderConfig,
  validateWithSchema,
} from "@eevee/protocol";
import { errorMessage, isRecord } from "../shared/guards.ts";
import { stripBom, stripJsonComments, stripJsonTrailingCommas } from "../shared/json.ts";

export type { CompatConfig, ModelEntryConfig, ModelOverrideConfig, ModelsConfig, ProviderConfig };

export class ModelsConfigError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`models.json ${path}: ${message}`);
    this.name = "ModelsConfigError";
    this.path = path;
  }
}

function jsonPointerToConfigPath(pointer: string, root: unknown): string {
  if (pointer.length === 0) return "";
  let cursor: unknown = root;
  let formatted = "";
  for (const rawSegment of pointer.slice(1).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cursor) && /^\d+$/.test(segment)) {
      formatted += `[${segment}]`;
      cursor = cursor[Number(segment)];
    } else {
      formatted = formatted.length === 0 ? segment : `${formatted}.${segment}`;
      cursor = isRecord(cursor) ? cursor[segment] : undefined;
    }
  }
  return formatted;
}

function formatValidationMessage(err: ValidationError): string {
  if (err.keyword === "type") {
    return err.message
      .replace(/^expected (object|array|integer)\b/, "expected an $1")
      .replace(/^expected (string|boolean|number)\b/, "expected a $1");
  }
  return err.message;
}

function omitUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(omitUndefined) as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = omitUndefined(entry);
  }
  return out as T;
}

export function parseModelsConfigValue(value: unknown): ModelsConfig {
  const checked = validateWithSchema(ModelsConfigInputSchema, value);
  if (!checked.ok) {
    const first = checked.errors[0];
    const path = first === undefined ? "" : jsonPointerToConfigPath(first.path, value);
    const message = first === undefined ? "invalid models.json" : formatValidationMessage(first);
    throw new ModelsConfigError(path, message);
  }
  return {
    providers: omitUndefined(checked.value.providers ?? {}),
  };
}

export function parseModelsConfig(text: string): ModelsConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonTrailingCommas(stripJsonComments(stripBom(text))));
  } catch (error) {
    throw new ModelsConfigError("", `invalid JSON: ${errorMessage(error)}`);
  }
  return parseModelsConfigValue(parsed);
}
