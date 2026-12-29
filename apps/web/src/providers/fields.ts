import {
  type CompatFieldInfo,
  REDACTED_SECRET,
  validateProviderBaseUrlCode,
} from "@eevee/protocol";
import { errorDetail } from "../lib/errors.ts";
import type { Labels } from "./labels.ts";

export function safeProblem(error: unknown, secrets: string[] = []) {
  let text = errorDetail(error);
  for (const secret of secrets) {
    if (secret.trim()) text = text.replaceAll(secret.trim(), REDACTED_SECRET);
  }
  return text
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [REDACTED]")
    .replace(/\b(?:sk|key)-[A-Za-z0-9_-]{8,}/g, REDACTED_SECRET);
}

export function checkUrl(value: string, required: boolean, t: Labels) {
  const url = value.trim();
  if ((url || required) && validateProviderBaseUrlCode(url)) throw new Error(t.badUrl);
  return url;
}

export function checkId(value: string, t: Labels) {
  const id = value.trim();
  if (!id || id === "." || id === "..") throw new Error(t.badId);
  return id;
}

export type HeaderRow = { id: number; name: string; value: string };
export function headerRows(headers?: Record<string, string>): HeaderRow[] {
  return Object.entries(headers ?? {}).map(([name, value], id) => ({ id, name, value }));
}

export function headerValues(
  rows: HeaderRow[],
  previous: Record<string, string> | undefined,
  t: Labels,
) {
  const saved = new Set(
    Object.entries(previous ?? {})
      .filter(([, v]) => v === REDACTED_SECRET)
      .map(([key]) => key.toLowerCase()),
  );
  const names = new Set<string>();
  const entries = new Map<string, string>();
  for (const row of rows) {
    const name = row.name.trim();
    const lower = name.toLowerCase();
    const value = row.value.trim();
    if (!name && !value) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value))
      throw new Error(t.badHeader);
    if (names.has(lower)) throw new Error(`${t.duplicateHeader} · ${name}`);
    if (value === REDACTED_SECRET && !saved.has(lower)) throw new Error(t.badMask);
    names.add(lower);
    entries.set(name, value);
  }
  return Object.fromEntries(entries);
}

export function parseJson(text: string, label: string, t: Labels): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} · ${t.invalidJson}`);
  }
}

export function jsonObject(text: string, label: string, t: Labels) {
  if (!text.trim()) return null;
  const value = parseJson(text, label, t);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} · ${t.invalidObject}`);
  return value as Record<string, unknown>;
}

export type CompatDraft = Record<string, { value?: unknown; text?: string }>;
export function compatDraft(values?: Record<string, unknown>): CompatDraft {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, { value }]));
}

export function compatText(kind: CompatFieldInfo["kind"], value: unknown) {
  if (value === undefined) return "";
  if (kind === "stringMap" && value && typeof value === "object")
    return Object.entries(value)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  return kind === "json" ? JSON.stringify(value, null, 2) : String(value);
}

function parseOption(key: string, text: string, kind: CompatFieldInfo["kind"], t: Labels) {
  const input = text.trim();
  if (!input) throw new Error(`${key} · ${t.invalidOption}`);
  switch (kind) {
    case "boolean":
      return input === "true";
    case "enum":
      return input;
    case "number": {
      const value = Number(input);
      if (!Number.isFinite(value)) throw new Error(`${key} · ${t.invalidNumber}`);
      return value;
    }
    case "stringMap": {
      const lines = input.split("\n").filter((line) => line.trim());
      return Object.fromEntries(
        lines.map((line) => {
          const index = line.indexOf("=");
          const name = line.slice(0, index).trim();
          if (index < 1 || !name) throw new Error(`${key} · ${t.invalidMap}`);
          return [name, line.slice(index + 1).trim()];
        }),
      );
    }
    case "json":
      return parseJson(input, key, t);
  }
}

export function compatValues(
  draft: CompatDraft,
  schema: CompatFieldInfo[],
  t: Labels,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(draft).map(([key, { value, text }]) => [
      key,
      text === undefined
        ? value
        : parseOption(key, text, schema.find((field) => field.key === key)?.kind ?? "json", t),
    ]),
  );
}
