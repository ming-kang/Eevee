import type { ModelAuth, ModelInputModality } from "@earendil-works/pi-ai";
import { assertProviderBaseUrl, CodedError, modelCatalogUrl } from "@eevee/protocol";
import { errorMessage, isRecord } from "../shared/guards.ts";
import { AUTH_HEADERS } from "./auth-headers.ts";
import { extractAuthSecrets, redactSecrets, withAbortTimeout } from "./sanitize.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 4096;
const MAX_MODELS = 2000;
const MAX_PAGES = 10;

type ProbedModel = {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly input?: readonly ModelInputModality[];
  readonly reasoning?: boolean;
};

type ProviderProbeResult = {
  readonly models: readonly ProbedModel[];
  readonly url: string;
  readonly pageCount: number;
  readonly truncated: boolean;
};

type ProbeProviderModelsOptions = {
  readonly baseUrl: string;
  readonly auth?: ModelAuth;
  readonly api?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};

function setHeader(headers: Record<string, string>, name: string, value: string | null): void {
  const existing = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  if (existing) delete headers[existing];
  if (value !== null) headers[name] = value;
}

function requestHeaders(
  auth: ModelAuth | undefined,
  api: string | undefined,
  bearerFallback: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth?.apiKey) {
    if (api === "anthropic-messages" && !bearerFallback) {
      setHeader(headers, AUTH_HEADERS.anthropic, auth.apiKey);
      setHeader(headers, "anthropic-version", "2023-06-01");
    } else if (api === "google-generative-ai" || api === "google-vertex") {
      setHeader(headers, AUTH_HEADERS.google, auth.apiKey);
    } else {
      setHeader(headers, AUTH_HEADERS.authorization, `Bearer ${auth.apiKey}`);
    }
  } else if (api === "anthropic-messages" && !bearerFallback) {
    setHeader(headers, "anthropic-version", "2023-06-01");
  }
  for (const [name, value] of Object.entries(auth?.headers ?? {})) {
    setHeader(headers, name, value);
  }
  return headers;
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!response.body) {
    const bytes = new TextEncoder().encode(await response.text());
    return {
      text: new TextDecoder().decode(bytes.slice(0, maxBytes)),
      truncated: bytes.byteLength > maxBytes,
    };
  }
  const reader = response.body.getReader();
  const readNext = async (): ReturnType<typeof reader.read> => {
    signal.throwIfAborted();
    const { promise: aborted, reject: rejectAbort } = Promise.withResolvers<never>();
    const abort = () => {
      void reader.cancel().catch(() => {});
      rejectAbort(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([reader.read(), aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await readNext();
      if (next.done) break;
      const remaining = maxBytes - total;
      if (next.value.byteLength > remaining) {
        chunks.push(next.value.slice(0, Math.max(0, remaining)));
        total += Math.max(0, remaining);
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(next.value);
      total += next.value.byteLength;
      if (total === maxBytes) {
        const lookahead = await readNext();
        if (!lookahead.done) {
          truncated = true;
          await reader.cancel().catch(() => {});
        }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseModel(entry: Record<string, unknown>, google: boolean): ProbedModel | undefined {
  const methods = entry.supportedGenerationMethods;
  if (google && Array.isArray(methods) && !methods.includes("generateContent")) return undefined;

  const explicitId = text(entry.id);
  const name = text(entry.name);
  const id = explicitId ?? (google ? name?.replace(/^models\//, "") : undefined);
  if (!id) return undefined;
  const displayName = text(entry.displayName) ?? text(entry.display_name) ?? (explicitId && name);
  const contextWindow =
    tokenCount(entry.contextWindow) ??
    tokenCount(entry.context_window) ??
    tokenCount(entry.context_length) ??
    tokenCount(entry.inputTokenLimit);
  const maxTokens =
    tokenCount(entry.maxTokens) ??
    tokenCount(entry.max_output_tokens) ??
    tokenCount(entry.max_tokens) ??
    tokenCount(entry.outputTokenLimit);
  const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
  const modalities = entry.input ?? entry.input_modalities ?? capabilities?.input;
  const input = Array.isArray(modalities)
    ? modalities.filter(
        (value): value is ModelInputModality => value === "text" || value === "image",
      )
    : [];
  const reasoning =
    [entry.reasoning, entry.thinking, capabilities?.reasoning].find(
      (value) => typeof value === "boolean",
    ) ??
    (Array.isArray(entry.supported_features)
      ? entry.supported_features.some(
          (feature) => feature === "reasoning" || feature === "thinking",
        )
      : undefined);

  return {
    id,
    ...(displayName && { name: displayName }),
    ...(contextWindow && { contextWindow }),
    ...(maxTokens && { maxTokens }),
    ...(input.length > 0 && { input: [...new Set(input)] }),
    ...(reasoning !== undefined && { reasoning }),
  };
}

function parsePage(payload: unknown, api: string | undefined) {
  if (!isRecord(payload)) {
    throw new InvalidCatalog("Model catalog response must be a JSON object");
  }
  const entries = Array.isArray(payload.data) ? payload.data : payload.models;
  if (!Array.isArray(entries)) {
    throw new InvalidCatalog("Model catalog response has no data[] or models[] array");
  }
  const google =
    api === "google-generative-ai" ||
    (api === undefined &&
      entries === payload.models &&
      entries.some((entry) => isRecord(entry) && text(entry.name)?.startsWith("models/")));
  const models: ProbedModel[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const model = parseModel(entry, google);
    if (model) models.push(model);
  }
  let next: [string, string] | undefined;
  if (google && typeof payload.nextPageToken === "string" && payload.nextPageToken) {
    next = ["pageToken", payload.nextPageToken];
  } else if (
    (api === undefined || api === "anthropic-messages") &&
    payload.has_more === true &&
    typeof payload.last_id === "string" &&
    payload.last_id
  ) {
    next = ["after_id", payload.last_id];
  }
  return { models, next };
}

function fallbackUrl(url: URL): URL {
  const next = new URL(url);
  next.pathname = next.pathname.replace(/\/anthropic(?:\/v1)?(?=\/models\/?$)/i, "");
  return next;
}

class InvalidCatalog extends Error {}

function parseCatalog(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new InvalidCatalog("Model catalog response is not valid JSON");
  }
}

function responseError(status: number, url: string, detail: string): CodedError {
  const message = `Provider probe failed (${status}) at ${url}${detail && `: ${detail}`}`;
  const extra = detail && { detail };
  if (status === 401 || status === 403) {
    return new CodedError("probe_unauthorized", message, { params: { status }, ...extra });
  }
  if (status === 404) {
    return new CodedError("probe_not_found", message, { params: { url }, ...extra });
  }
  return new CodedError("probe_http_error", message, { params: { status }, ...extra });
}

function failureText(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined
    ? errorMessage(error)
    : `${errorMessage(error)} (${errorMessage(cause)})`;
}

export async function probeProviderModels(
  options: ProbeProviderModelsOptions,
): Promise<ProviderProbeResult> {
  assertProviderBaseUrl(options.baseUrl);
  const base = new URL(options.baseUrl);

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const authSecrets = extractAuthSecrets(options.auth);

  return withAbortTimeout(timeoutMs, options.signal, async ({ signal, timedOut }) => {
    let catalog = modelCatalogUrl(base, options.api);
    try {
      let current = catalog;
      let bearerFallback = false;
      let pageCount = 0;
      let truncated = false;
      const models: ProbedModel[] = [];
      const seen = new Set<string>();

      for (let page = 0; page < MAX_PAGES; page++) {
        signal.throwIfAborted();
        const response = await fetchImpl(current, {
          headers: requestHeaders(options.auth, options.api, bearerFallback),
          signal,
        });
        if (!response.ok) {
          const body = await readBoundedBody(response, MAX_ERROR_BYTES, signal);
          const canFallback =
            options.api === "anthropic-messages" &&
            !bearerFallback &&
            page === 0 &&
            [401, 403, 404].includes(response.status);
          if (canFallback) {
            catalog = fallbackUrl(catalog);
            current = catalog;
            bearerFallback = true;
            page--;
            continue;
          }
          throw responseError(
            response.status,
            catalog.toString(),
            redactSecrets(`${body.text.trim()}${body.truncated ? "…" : ""}`, authSecrets),
          );
        }

        const body = await readBoundedBody(response, MAX_BODY_BYTES, signal);
        if (body.truncated) throw new InvalidCatalog("Provider model catalog exceeded 8 MiB");
        const parsed = parsePage(parseCatalog(body.text), options.api);
        pageCount++;
        for (const model of parsed.models) {
          if (seen.has(model.id)) continue;
          seen.add(model.id);
          models.push(model);
          if (models.length === MAX_MODELS) break;
        }
        if (models.length >= MAX_MODELS) {
          truncated = true;
          break;
        }

        if (!parsed.next || bearerFallback) break;
        if (page + 1 === MAX_PAGES) {
          truncated = true;
          break;
        }
        current = new URL(catalog);
        current.searchParams.set(...parsed.next);
      }

      return { models, url: catalog.toString(), pageCount, truncated };
    } catch (error) {
      if (timedOut()) {
        throw new CodedError("probe_timeout", `Provider probe timed out after ${timeoutMs}ms`, {
          params: { seconds: timeoutMs / 1000 },
        });
      }
      if (options.signal?.aborted) throw new Error("Provider probe aborted");
      if (error instanceof CodedError) throw error;
      const detail = redactSecrets(failureText(error), authSecrets, MAX_ERROR_BYTES);
      const params = { url: catalog.toString() };
      throw error instanceof InvalidCatalog
        ? new CodedError("probe_response_invalid", detail, { params })
        : new CodedError(
            "probe_unreachable",
            `Provider probe could not reach ${params.url}: ${detail}`,
            { params, detail },
          );
    }
  });
}
