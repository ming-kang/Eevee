import type { Schema, Static } from "@earendil-works/pi-schema";
import {
  API_PREFIX,
  type ApiError,
  ApiErrorSchema,
  parseWithSchema,
  validateWithSchema,
} from "../schemas/common.ts";
import { parseSseStream, type SseEvent } from "../sse.ts";

export class EeveeApiError extends Error {
  readonly status: number;
  readonly error: ApiError;

  constructor(status: number, error: ApiError) {
    super(error.detail ? `${error.message}: ${error.detail}` : error.message);
    this.name = "EeveeApiError";
    this.status = status;
    this.error = error;
  }
}

type SseRequestOptions<T> = {
  readonly signal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly isTerminal: (event: T) => boolean;
};

export type EeveeClientOptions = {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
};

export function parseJsonString(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

export class HttpTransport {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: EeveeClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  get<S extends Schema>(path: string, schema: S, signal?: AbortSignal): Promise<Static<S>> {
    return this.requestJson("GET", path, schema, undefined, signal);
  }

  post<S extends Schema>(
    path: string,
    schema: S,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.requestJson("POST", path, schema, body, signal);
  }

  put<S extends Schema>(
    path: string,
    schema: S,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.requestJson("PUT", path, schema, body, signal);
  }

  patch<S extends Schema>(
    path: string,
    schema: S,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.requestJson("PATCH", path, schema, body, signal);
  }

  del<S extends Schema>(path: string, schema: S, signal?: AbortSignal): Promise<Static<S>> {
    return this.requestJson("DELETE", path, schema, undefined, signal);
  }

  #url(path: string): string {
    return `${this.#baseUrl}${API_PREFIX}${path}`;
  }

  async requestJson<S extends Schema>(
    method: string,
    path: string,
    schema: S,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.#requestJson(
      method,
      path,
      schema,
      body === undefined ? undefined : JSON.stringify(body),
      "application/json",
      signal,
    );
  }

  putText<S extends Schema>(
    path: string,
    schema: S,
    body: string,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.#requestJson("PUT", path, schema, body, "text/plain; charset=utf-8", signal);
  }

  async #requestJson<S extends Schema>(
    method: string,
    path: string,
    schema: S,
    body: string | undefined,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    const response = await this.#fetch(this.#url(path), {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": contentType }),
      },
      ...(body === undefined ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });

    if (!response.ok) {
      throw await this.#readApiError(response);
    }

    const text = await response.text();
    const raw = parseJsonString(text, `${method} ${path}`);
    return parseWithSchema(schema, raw, `${method} ${path} response`);
  }

  async *streamDecodedSse<T>(
    path: string,
    options: SseRequestOptions<T>,
    decode: (frame: SseEvent) => T | undefined,
  ): AsyncGenerator<T> {
    const response = await this.#fetch(this.#url(path), {
      method: "GET",
      headers: { Accept: "text/event-stream", ...options.headers },
      signal: options.signal,
    });
    if (!response.ok) throw await this.#readApiError(response);
    if (response.body === null) throw new Error(`Expected SSE response body from GET ${path}`);
    for await (const sse of parseSseStream(response.body, options.signal)) {
      const decoded = decode(sse);
      if (decoded === undefined) continue;
      yield decoded;
      if (options.isTerminal(decoded)) return;
    }
  }

  decodeSseEvent<S extends Schema>(sse: SseEvent, schema: S, label: string): Static<S> {
    return parseWithSchema(schema, parseJsonString(sse.data, label), label);
  }

  async #readApiError(response: Response): Promise<EeveeApiError> {
    const text = await response.text().catch(() => "");
    if (text.length > 0) {
      try {
        const parsed: unknown = JSON.parse(text);
        const checked = validateWithSchema(ApiErrorSchema, parsed);
        if (checked.ok) return new EeveeApiError(response.status, checked.value);
      } catch {}
    }
    const fallbackMessage = response.statusText || `HTTP ${response.status}`;
    return new EeveeApiError(response.status, {
      code: "http_error",
      message: fallbackMessage,
      ...(text.length > 0 ? { detail: text } : {}),
    });
  }
}
