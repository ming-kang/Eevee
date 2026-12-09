import {
  type ProviderDetail,
  type ProviderSummary,
  REDACTED_SECRET,
  type UpsertProviderRequest,
} from "@eevee/protocol";
import { type Translate, translate } from "./i18n-core.ts";

type ProviderFormSource = Pick<ProviderDetail, "name" | "baseUrl" | "api" | "config"> & {
  models: readonly Pick<ProviderDetail["models"][number], "baseUrl" | "api">[];
};

export function providerFields(provider?: ProviderFormSource) {
  return {
    name: provider?.config?.name ?? provider?.name ?? "",
    baseUrl: provider?.config?.baseUrl ?? provider?.baseUrl ?? "",
    api: provider?.config?.api ?? provider?.api ?? "",
  };
}

export function modelDefaultPlaceholder(provider: ProviderFormSource, field: "baseUrl" | "api") {
  const value = provider.models[0]?.[field];
  return value && provider.models.every((model) => model[field] === value)
    ? `Override model default: ${value}`
    : "Set provider override";
}

type Fields = ReturnType<typeof providerFields>;

export function providerFieldPatch(fields: Fields, original?: Fields): UpsertProviderRequest {
  const input: UpsertProviderRequest = {};
  for (const field of ["name", "baseUrl", "api"] as const) {
    const value = fields[field].trim();
    if (value !== original?.[field].trim()) input[field] = value || null;
  }
  return input;
}

export function connectionDefaults(provider: ProviderFormSource) {
  const uniform = (field: "baseUrl" | "api") => {
    const value = provider.models[0]?.[field];
    return (
      provider[field] ??
      (value && provider.models.every((model) => model[field] === value) ? value : undefined)
    );
  };
  return { baseUrl: uniform("baseUrl"), api: uniform("api") };
}

export function credentialSource(provider: Pick<ProviderDetail, "authSource" | "config">) {
  return provider.authSource === "models.json"
    ? (provider.config?.apiKeyRef ?? provider.authSource)
    : provider.authSource;
}

export function configuredProviders(providers: ProviderSummary[], search: string) {
  const query = search.trim().toLowerCase();
  return providers
    .filter(
      (provider) =>
        (provider.configured || provider.hasConfigOverride || provider.kind === "custom") &&
        [provider.name, provider.id].some((value) => value.toLowerCase().includes(query)),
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
  preservedRedacted?: ReadonlySet<string>,
) {
  const entries = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const { name, value } of rows) {
    const key = name.trim();
    const trimmed = value.trim();
    if (!key && !trimmed) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key))
      throw new Error(t("Enter a valid HTTP header name."));
    if (usedNames.has(key.toLowerCase()))
      throw new Error(t("Duplicate HTTP header: {name}", { name: key }));
    if (trimmed === REDACTED_SECRET && !preservedRedacted?.has(key.toLowerCase()))
      throw new Error(t("Enter the real value for header {name}.", { name: key }));
    usedNames.add(key.toLowerCase());
    entries.set(key, trimmed);
  }
  return Object.fromEntries(entries);
}

export function jsonText(value: Readonly<Record<string, unknown>> | undefined): string {
  return value === undefined ? "" : JSON.stringify(value, null, 2);
}

export function jsonObject(
  text: string,
  label: string,
  t: Translate = translate.bind(undefined, "en"),
): Record<string, unknown> | null {
  if (!text.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(t("{label} must be valid JSON.", { label }), { cause });
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(t("{label} must be a JSON object.", { label }));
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
