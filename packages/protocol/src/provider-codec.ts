import type { ConnectionNote } from "./schemas/models.ts";

export function modelCatalogUrl(base: URL, api?: string): URL {
  const url = new URL(base);
  url.search = "";
  url.hash = "";
  const path = url.pathname.replace(/\/+$/, "");
  if (api === "anthropic-messages" && !/\/v1(?:\/anthropic)?$/i.test(path)) {
    url.pathname = `${path}/v1/models`.replace(/^\/\//, "/");
  } else {
    url.pathname = `${path}/models`.replace(/^\/\//, "/");
  }
  return url;
}

export type ProviderBaseUrlErrorCode =
  | "required"
  | "whitespace"
  | "absolute"
  | "protocol"
  | "credentials"
  | "query_or_fragment";

export const PROVIDER_BASE_URL_ERRORS: Readonly<Record<ProviderBaseUrlErrorCode, string>> = {
  required: "Base URL is required",
  whitespace: "Base URL must not have leading or trailing whitespace",
  absolute: "Base URL must be an absolute URL",
  protocol: "Base URL must use http or https",
  credentials: "Base URL must not contain credentials",
  query_or_fragment: "Base URL must not contain a query string or fragment",
};

export function validateProviderBaseUrlCode(raw: string): ProviderBaseUrlErrorCode | undefined {
  if (raw.trim().length === 0) return "required";
  if (raw !== raw.trim()) return "whitespace";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "absolute";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "protocol";
  if (url.username || url.password) return "credentials";
  if (url.search || url.hash) return "query_or_fragment";
  return undefined;
}

export function validateProviderBaseUrl(raw: string): string | undefined {
  const code = validateProviderBaseUrlCode(raw);
  return code === undefined ? undefined : PROVIDER_BASE_URL_ERRORS[code];
}

export function providerBaseUrlPlaceholder(api?: string): string {
  switch (api) {
    case "anthropic-messages":
      return "https://api.anthropic.com";
    case "azure-openai-responses":
      return "https://RESOURCE.openai.azure.com/openai/v1";
    case "google-generative-ai":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "google-vertex":
      return "https://REGION-aiplatform.googleapis.com/v1";
    case "bedrock-converse-stream":
      return "https://bedrock-runtime.REGION.amazonaws.com";
    default:
      return "https://api.example.com/v1";
  }
}

function parseValidatedBaseUrl(raw: string): URL | undefined {
  if (raw.trim().length === 0 || raw !== raw.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.search || url.hash) return undefined;
  return url;
}

export function describeProviderConnectionUrl(baseUrl: string, api?: string): string | undefined {
  const parsed = parseValidatedBaseUrl(baseUrl);
  if (parsed === undefined) return undefined;
  return modelCatalogUrl(parsed, api).toString();
}

export function describeProviderConnectionNote(
  baseUrl: string | undefined,
  api?: string,
): ConnectionNote | undefined {
  if (baseUrl === undefined) return undefined;
  const parsed = parseValidatedBaseUrl(baseUrl);
  if (parsed === undefined) return undefined;
  const catalogUrl = modelCatalogUrl(parsed, api);
  const doubledV1 = /\/v1\/v1(?:\/|$)/i.test(catalogUrl.pathname);
  return {
    text: catalogUrl.toString(),
    ...(doubledV1 ? { warning: true } : {}),
  };
}
