import { API_PREFIX, ApiErrorSchema, validateWithSchema } from "@eevee/protocol";
import { createEeveeClient, EeveeApiError } from "@eevee/protocol/client";

export const client = createEeveeClient({ baseUrl: "" });

export async function requestRaw(path: string, options?: RequestInit) {
  const response = await fetch(API_PREFIX + path, options);
  if (response.ok) return response;
  const text = await response.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {}
  const checked = validateWithSchema(ApiErrorSchema, value);
  throw new EeveeApiError(
    response.status,
    checked.ok
      ? checked.value
      : {
          code: "http_error",
          message: response.statusText || `HTTP ${response.status}`,
          detail: text,
        },
  );
}

export async function fetchBinary(path: string, signal?: AbortSignal) {
  return (await requestRaw(path, { signal })).blob();
}
