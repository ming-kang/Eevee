import {
  deepEqualJson,
  describeProviderConnectionNote,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type ProviderSummary,
  REDACTED_SECRET,
  type UpsertProviderRequest,
  validateProviderBaseUrlCode,
} from "@eevee/protocol";
import { type Problem, ProblemError } from "./error-messages.ts";
import { FieldErrors, type FieldIssues } from "./form-errors.ts";
import { type Translate, translate } from "./i18n-core.ts";

type ProviderFormSource = Pick<ProviderDetail, "kind" | "baseUrl" | "api" | "config">;

type BuiltinCatalogEntry = Pick<ProviderCatalogResponse["providers"][number], "baseUrl" | "apis">;

type ProviderFields = {
  name: string;
  baseUrl: string;
  api: string;
  authHeader: boolean | undefined;
  headers: Record<string, string>;
  compat: Record<string, unknown>;
};

export function providerConfigPatch(
  fields: ProviderFields,
  previous: ProviderDetail["config"],
): UpsertProviderRequest {
  const patch: UpsertProviderRequest = {};
  for (const field of ["name", "baseUrl", "api"] as const) {
    const value = fields[field].trim();
    if (value !== (previous?.[field] ?? "").trim()) patch[field] = value || null;
  }
  if (fields.authHeader !== previous?.authHeader) patch.authHeader = fields.authHeader ?? null;
  if (!deepEqualJson(fields.headers, previous?.headers ?? {})) {
    patch.headers = Object.keys(fields.headers).length ? fields.headers : null;
  }
  if (!deepEqualJson(fields.compat, previous?.compat ?? {})) {
    patch.compat = Object.keys(fields.compat).length ? fields.compat : null;
  }
  return patch;
}

export function providerBaseUrlError(
  raw: string,
  required: boolean,
  t: Translate = translate.bind(undefined, "en"),
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return required ? t("Base URL is required.") : undefined;
  switch (validateProviderBaseUrlCode(trimmed)) {
    case undefined:
      return undefined;
    case "protocol":
      return t("Base URL must use http:// or https://.");
    case "credentials":
      return t("Base URL must not contain credentials.");
    case "query_or_fragment":
      return t("Base URL must not contain a query string or fragment.");
    default:
      return t("Enter a valid base URL.");
  }
}

export function connectionDefaults(provider: ProviderFormSource, builtin?: BuiltinCatalogEntry) {
  if (provider.kind === "custom") return { baseUrl: undefined, api: undefined };
  return {
    baseUrl:
      builtin?.baseUrl ?? (provider.config?.baseUrl === undefined ? provider.baseUrl : undefined),
    api:
      builtin?.apis.length === 1
        ? builtin.apis[0]
        : provider.config?.api === undefined
          ? provider.api
          : undefined,
  };
}

export function credentialSource(provider: Pick<ProviderDetail, "authSource" | "config">) {
  return provider.authSource === "models.json"
    ? (provider.config?.apiKeyRef ?? provider.authSource)
    : provider.authSource;
}

export function repeatedVersionNote(
  baseUrl: string | undefined,
  api?: string,
): Problem | undefined {
  const note = describeProviderConnectionNote(baseUrl, api);
  return note?.warning
    ? {
        text: "This URL repeats /v1, so models would be requested from {url}.",
        params: { url: note.text },
      }
    : undefined;
}

export const SEARCH_THRESHOLD = 8;

export function configuredProviders(
  providers: ProviderSummary[],
  search: string,
  include?: string,
) {
  const query = search.trim().toLowerCase();
  return providers
    .filter(
      (provider) =>
        (provider.configured ||
          provider.hasConfigOverride ||
          provider.kind === "custom" ||
          provider.id === include) &&
        [provider.name, provider.id, provider.authMethods.oauthLabel].some((value) =>
          value?.toLowerCase().includes(query),
        ),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type HeaderRow = { id: number; name: string; value: string };

export function headerRows(headers?: Record<string, string>): HeaderRow[] {
  return Object.entries(headers ?? {}).map(([name, value], id) => ({ id, name, value }));
}

export function headerValues(
  rows: HeaderRow[],
  t: Translate = translate.bind(undefined, "en"),
  previous?: Readonly<Record<string, string>>,
) {
  const preservedRedacted = new Set(
    Object.entries(previous ?? {})
      .filter(([, value]) => value === REDACTED_SECRET)
      .map(([key]) => key.toLowerCase()),
  );
  const entries = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const { id, name, value } of rows) {
    const reject = (message: string) => new FieldErrors({ [`header-${id}`]: message });
    const key = name.trim();
    const trimmed = value.trim();
    if (!key && !trimmed) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key))
      throw reject(t("Enter a valid HTTP header name."));
    if (usedNames.has(key.toLowerCase()))
      throw reject(t("Duplicate HTTP header: {name}", { name: key }));
    if (trimmed === REDACTED_SECRET && !preservedRedacted.has(key.toLowerCase()))
      throw reject(t("Enter the real value for header {name}.", { name: key }));
    usedNames.add(key.toLowerCase());
    entries.set(key, trimmed);
  }
  return Object.fromEntries(entries);
}

export function parseHeaders(
  rows: HeaderRow[],
  t: Translate,
  previous?: Readonly<Record<string, string>>,
): { headers?: Record<string, string>; issues: FieldIssues } {
  try {
    return { headers: headerValues(rows, t, previous), issues: {} };
  } catch (error) {
    if (!(error instanceof FieldErrors)) throw error;
    return { issues: error.fields };
  }
}

export function jsonText(value: Readonly<Record<string, unknown>> | undefined): string {
  return value === undefined ? "" : JSON.stringify(value, null, 2);
}

export function jsonObject(text: string, label: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new ProblemError({ text: "{label} must be valid JSON.", params: { label } }, { cause });
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProblemError({ text: "{label} must be a JSON object.", params: { label } });
  return value as Record<string, unknown>;
}

export function isJsonObject(text: string): boolean {
  try {
    jsonObject(text, "");
    return true;
  } catch {
    return false;
  }
}
