import type { CompatFieldInfo } from "@eevee/protocol";
import { type Translate, translate } from "../i18n-core.ts";

export type CompatDraft = {
  readonly values: Readonly<Record<string, unknown>>;
  readonly pending: Readonly<Record<string, string>>;
};

export function compatDraftFrom(value?: Readonly<Record<string, unknown>>): CompatDraft {
  return { values: { ...(value ?? {}) }, pending: {} };
}

export function compatDraftKeys(draft: CompatDraft): string[] {
  return [...new Set([...Object.keys(draft.values), ...Object.keys(draft.pending)])];
}

export function compatKind(
  compatFields: readonly CompatFieldInfo[],
  key: string,
): CompatFieldInfo["kind"] {
  return compatFields.find((field) => field.key === key)?.kind ?? "json";
}

export function setCompatValue(draft: CompatDraft, key: string, value: unknown): CompatDraft {
  const values = { ...draft.values };
  if (value === undefined) delete values[key];
  else values[key] = value;
  const pending = { ...draft.pending };
  delete pending[key];
  return { values, pending };
}

export function setCompatText(draft: CompatDraft, key: string, text: string): CompatDraft {
  return { values: draft.values, pending: { ...draft.pending, [key]: text } };
}

export function removeCompatKey(draft: CompatDraft, key: string): CompatDraft {
  return setCompatValue(draft, key, undefined);
}

export function parseCompatText(
  kind: CompatFieldInfo["kind"],
  text: string,
  label: string,
  t: Translate = translate.bind(undefined, "en"),
): unknown {
  const trimmed = text.trim();
  if (kind === "number") {
    const value = Number(trimmed);
    if (!Number.isFinite(value)) throw new Error(t("{label} must be a valid number.", { label }));
    return value;
  }
  if (kind === "stringMap") {
    const out: Record<string, string> = {};
    for (const line of trimmed.split("\n")) {
      const entry = line.trim();
      if (!entry) continue;
      const split = entry.indexOf("=");
      if (split < 1) throw new Error(t("{label} must use key=value lines.", { label }));
      out[entry.slice(0, split).trim()] = entry.slice(split + 1).trim();
    }
    return out;
  }
  try {
    return JSON.parse(trimmed);
  } catch (cause) {
    throw new Error(t("{label} must be valid JSON.", { label }), { cause });
  }
}

export function isCompatTextValid(kind: CompatFieldInfo["kind"], text: string): boolean {
  if (!text.trim()) return true;
  try {
    parseCompatText(kind, text, "", (key) => key);
    return true;
  } catch {
    return false;
  }
}

export function compatDraftError(
  draft: CompatDraft,
  compatFields: readonly CompatFieldInfo[],
  t: Translate = translate.bind(undefined, "en"),
): string | undefined {
  for (const [key, text] of Object.entries(draft.pending)) {
    if (!text.trim()) continue;
    try {
      parseCompatText(compatKind(compatFields, key), text, key, t);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return undefined;
}

export function compatFieldText(kind: CompatFieldInfo["kind"], value: unknown): string {
  if (value === undefined) return "";
  if (kind === "stringMap" && value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value)
      .map(([key, item]) => `${key}=${typeof item === "string" ? item : JSON.stringify(item)}`)
      .join("\n");
  }
  return JSON.stringify(value, null, 2);
}

export function formatCompatValue(value: unknown): string {
  return value === undefined ? "" : JSON.stringify(value);
}

export function buildCompatPayload(
  draft: CompatDraft,
  compatFields: readonly CompatFieldInfo[],
  t: Translate = translate.bind(undefined, "en"),
): Record<string, unknown> {
  const section = t("Compatibility options");
  const out: Record<string, unknown> = {};
  for (const key of compatDraftKeys(draft)) {
    const text = draft.pending[key];
    if (text !== undefined) {
      if (!text.trim()) continue;
      out[key] = parseCompatText(compatKind(compatFields, key), text, `${section} · ${key}`, t);
      continue;
    }
    const value = draft.values[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}
