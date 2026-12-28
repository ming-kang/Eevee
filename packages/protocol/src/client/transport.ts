import type { Schema, Static } from "@earendil-works/pi-schema";
import { type ApiErrorCode, type ApiErrorParams, isApiErrorCode } from "../errors.ts";
import {
  API_PREFIX,
  type ApiError,
  ApiErrorSchema,
  LiveFrameSchema,
  parseWithSchema,
  validateWithSchema,
} from "../schemas/common.ts";

export class EeveeApiError extends Error {
  readonly status: number;
  readonly error: ApiError;

  constructor(status: number, error: ApiError) {
    const { message, detail } = error;
    super(!detail || message.includes(detail) ? message : `${message}: ${detail}`);
    this.name = "EeveeApiError";
    this.status = status;
    this.error = error;
  }
}

export function isApiError<C extends ApiErrorCode>(
  error: unknown,
  ...codes: readonly C[]
): error is EeveeApiError & {
  readonly error: ApiError & { readonly code: C; readonly params: ApiErrorParams<C> };
} {
  return (
    error instanceof EeveeApiError &&
    isApiErrorCode(error.error.code) &&
    (codes as readonly string[]).includes(error.error.code)
  );
}

export class EeveeConnectionError extends Error {
  constructor(options?: ErrorOptions) {
    super("Cannot reach the Eevee Engine", options);
    this.name = "EeveeConnectionError";
  }
}

async function connected<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (cause) {
    if (cause instanceof TypeError) throw new EeveeConnectionError({ cause });
    throw cause;
  }
}

type StreamOptions<T> = {
  readonly signal?: AbortSignal;
  readonly isTerminal: (event: T) => boolean;
};

export type EeveeClientOptions = {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
};

function parseJsonString(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function* readMessages(url: string, signal?: AbortSignal): AsyncGenerator<string> {
  if (signal?.aborted) return;
  const socket = new WebSocket(url);
  const received: string[] = [];
  let closed: { readonly wasClean: boolean } | undefined;
  let wake = () => {};
  socket.onmessage = ({ data }) => {
    received.push(String(data));
    wake();
  };
  socket.onclose = (event) => {
    closed = event;
    wake();
  };
  const onAbort = () => wake();
  signal?.addEventListener("abort", onAbort);
  try {
    while (!signal?.aborted) {
      const message = received.shift();
      if (message !== undefined) {
        yield message;
      } else if (closed === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else {
        if (!closed.wasClean) throw new EeveeConnectionError();
        return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    socket.close();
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

  #send(path: string, init: RequestInit): Promise<Response> {
    return connected(this.#fetch(`${this.#baseUrl}${API_PREFIX}${path}`, init));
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

  postBlob<S extends Schema>(
    path: string,
    schema: S,
    body: Blob,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    return this.#requestJson("POST", path, schema, body, "application/octet-stream", signal);
  }

  async #requestJson<S extends Schema>(
    method: string,
    path: string,
    schema: S,
    body: string | Blob | undefined,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<Static<S>> {
    const response = await this.#send(path, {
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

    const text = await connected(response.text());
    const raw = parseJsonString(text, `${method} ${path}`);
    return parseWithSchema(schema, raw, `${method} ${path} response`);
  }

  async *stream<T>(
    path: string,
    options: StreamOptions<T>,
    decode: (event: string, data: unknown) => T | undefined,
  ): AsyncGenerator<T> {
    const url = `${this.#baseUrl}${API_PREFIX}${path}`;
    for await (const message of readMessages(url, options.signal)) {
      const label = `stream ${path}`;
      const frame = parseWithSchema(LiveFrameSchema, parseJsonString(message, label), label);
      if ("error" in frame) throw new EeveeApiError(frame.status, frame.error);
      const decoded = decode(frame.event, frame.data);
      if (decoded === undefined) continue;
      yield decoded;
      if (options.isTerminal(decoded)) return;
    }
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
    return new EeveeApiError(response.status, {
      code: "http_error",
      message: response.statusText || `HTTP ${response.status}`,
      ...(text.length > 0 ? { detail: text } : {}),
    });
  }
}
