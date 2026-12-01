import type { ValidationError } from "@earendil-works/pi-schema";
import {
  type CompatConfig,
  type ModelEntryConfig,
  type ModelOverrideConfig,
  type ModelsConfig,
  type ModelsConfigDiagnostic,
  ModelsConfigInputSchema,
  type ProviderConfig,
  validateWithSchema,
} from "@eevee/protocol";
import { errorMessage, isRecord } from "../shared/guards.ts";
import { stripBom, stripJsonComments, stripJsonTrailingCommas } from "../shared/json.ts";

export type { CompatConfig, ModelEntryConfig, ModelOverrideConfig, ModelsConfig, ProviderConfig };

export type LenientModelsConfigParseResult = {
  readonly config: ModelsConfig;
  readonly diagnostics: readonly ModelsConfigDiagnostic[];
  readonly fatal: boolean;
};

export class ModelsConfigError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`models.json ${path}: ${message}`);
    this.name = "ModelsConfigError";
    this.path = path;
  }
}

function errorPosition(text: string, error: unknown): { line?: number; column?: number } {
  if (text.length === 0 || !(error instanceof Error)) return {};
  const lineMatch = /line (\d+) column (\d+)/i.exec(error.message);
  if (lineMatch) return { line: Number(lineMatch[1]), column: Number(lineMatch[2]) };
  const positionMatch = /position (\d+)/i.exec(error.message);
  if (!positionMatch) return {};
  const position = Number(positionMatch[1]);
  const before = text.slice(0, position);
  const lines = before.split(/\r\n|\r|\n/);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

export function modelsConfigDiagnosticFor(
  error: unknown,
  text = "",
  fallbackPath = "",
): ModelsConfigDiagnostic {
  return {
    path: error instanceof ModelsConfigError ? error.path : fallbackPath,
    message: errorMessage(error),
    ...errorPosition(text, error),
  };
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

function validateModelsConfigInput(
  value: unknown,
):
  | { readonly ok: true; readonly config: ModelsConfig }
  | { readonly ok: false; readonly error: ModelsConfigError } {
  const checked = validateWithSchema(ModelsConfigInputSchema, value);
  if (!checked.ok) {
    const first = checked.errors[0];
    const path = first === undefined ? "" : jsonPointerToConfigPath(first.path, value);
    const message = first === undefined ? "invalid models.json" : formatValidationMessage(first);
    return { ok: false, error: new ModelsConfigError(path, message) };
  }
  return {
    ok: true,
    config: { providers: omitUndefined(checked.value.providers ?? {}) },
  };
}

export function parseModelsConfigValue(value: unknown): ModelsConfig {
  const result = validateModelsConfigInput(value);
  if (!result.ok) throw result.error;
  return result.config;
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

export function parseModelsConfigLenient(text: string): LenientModelsConfigParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonTrailingCommas(stripJsonComments(stripBom(text))));
  } catch (error) {
    const configError = new ModelsConfigError("", `invalid JSON: ${errorMessage(error)}`);
    return {
      config: { providers: {} },
      diagnostics: [modelsConfigDiagnosticFor(configError, text)],
      fatal: true,
    };
  }

  if (!isRecord(parsed)) {
    const result = validateModelsConfigInput(parsed);
    const error = result.ok ? new ModelsConfigError("", "expected an object") : result.error;
    return {
      config: { providers: {} },
      diagnostics: [modelsConfigDiagnosticFor(error)],
      fatal: true,
    };
  }

  if (parsed.providers === undefined) {
    return { config: { providers: {} }, diagnostics: [], fatal: false };
  }

  if (!isRecord(parsed.providers)) {
    const result = validateModelsConfigInput({ providers: parsed.providers });
    const error = result.ok
      ? new ModelsConfigError("providers", "expected an object")
      : result.error;
    return {
      config: { providers: {} },
      diagnostics: [modelsConfigDiagnosticFor(error)],
      fatal: true,
    };
  }

  const validEntries: [string, ProviderConfig][] = [];
  const diagnostics: ModelsConfigDiagnostic[] = [];
  for (const [providerId, rawProvider] of Object.entries(parsed.providers)) {
    const result = validateModelsConfigInput({ providers: { [providerId]: rawProvider } });
    if (!result.ok) {
      diagnostics.push(modelsConfigDiagnosticFor(result.error, "", `providers.${providerId}`));
      continue;
    }
    const provider = result.config.providers[providerId];
    if (provider !== undefined) {
      validEntries.push([providerId, provider]);
    }
  }

  return {
    config: { providers: Object.fromEntries(validEntries) },
    diagnostics,
    fatal: false,
  };
}
