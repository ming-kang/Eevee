import { isUtf8 } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { ConversationWindow, EntryId } from "@earendil-works/pi-durable";
import {
  bool,
  int,
  obj,
  oneOf,
  opt,
  type Schema,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import type { ListTasksOptions, OutputReadOptions } from "@eevee/core";
import { parseTimeBound } from "@eevee/memory";
import {
  type ApiError,
  EntriesQuerySchema,
  type InboxId,
  InboxIdSchema,
  type ListDirectoriesQuery,
  ListDirectoriesQuerySchema,
  ListTasksQuerySchema,
  MemoryLeafKindSchema,
  MemorySearchOrderSchema,
  ModelsQuerySchema,
  ProjectEventsQuerySchema,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectFileTreeQuery,
  ProjectFileTreeQuerySchema,
  ProjectIdSchema,
  parseWithSchema,
  ReadTaskQuerySchema,
  type StreamTaskQuery,
  StreamTaskQuerySchema,
  type TicketEventsQuery,
  TicketEventsQuerySchema,
  TodayDateSchema,
  WindowQuerySchema,
} from "@eevee/protocol";
import { isBlobId } from "./conversation-blobs.ts";
import { EngineError, type ListEntriesParams } from "./engine.ts";
import { parseQueryParams } from "./engine-error.ts";
import type { ProjectMemorySearchOptions } from "./engine-memory.ts";

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_MESSAGE_BODY_BYTES = 24 * 1024 * 1024;
const JSON_GZIP_MIN_BYTES = 2048;

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const acceptEncoding = res.req?.headers["accept-encoding"];
  const shouldGzip =
    raw.length >= JSON_GZIP_MIN_BYTES &&
    typeof acceptEncoding === "string" &&
    acceptEncoding.includes("gzip") &&
    !(extraHeaders !== undefined && "Content-Encoding" in extraHeaders);
  const payload = shouldGzip ? gzipSync(raw, { level: 1 }) : raw;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    ...(shouldGzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendApiError(
  res: ServerResponse,
  status: number,
  error: ApiError,
  extraHeaders?: Record<string, string>,
): void {
  sendJson(res, status, error, extraHeaders);
}

export function sendMethodNotAllowed(res: ServerResponse, method: string, allow: string): void {
  sendApiError(
    res,
    405,
    { code: "method_not_allowed", message: `Method ${method} not allowed` },
    { Allow: allow },
  );
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      throw new EngineError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let tooLarge = false;

  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      chunks.length = 0;
      tooLarge = true;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }

  if (tooLarge) {
    throw new EngineError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
  }

  return Buffer.concat(chunks);
}

async function readRawBodyText(req: IncomingMessage, maxBytes?: number): Promise<string> {
  return (await readRawBody(req, maxBytes)).toString("utf8").trim();
}

export async function readUtf8Body(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const body = await readRawBody(req, maxBytes);
  if (!isUtf8(body)) {
    throw new EngineError(400, "invalid_request", "Workspace file body must be UTF-8");
  }
  return body;
}
async function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  const text = await readRawBodyText(req, maxBytes);
  if (text.length === 0) {
    throw new EngineError(400, "invalid_json", "Request body must not be empty");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new EngineError(
      400,
      "invalid_json",
      "Malformed JSON request body",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function readOptionalJsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await readRawBodyText(req);
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new EngineError(
      400,
      "invalid_json",
      "Malformed JSON request body",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function readBody<S extends Schema>(
  req: IncomingMessage,
  schema: S,
  label: string,
  maxBytes?: number,
): Promise<Static<S>> {
  return parseWithSchema(schema, await readJsonBody(req, maxBytes), label);
}

export async function readOptionalBody<S extends Schema>(
  req: IncomingMessage,
  schema: S,
  label: string,
): Promise<Static<S>> {
  return parseWithSchema(schema, await readOptionalJsonBody(req), label);
}

type QueryCoercer = (raw: string, key: string) => unknown;

function queryInt(raw: string, key: string): number {
  if (!/^-?(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new EngineError(400, "invalid_query", `Query parameter ${key} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new EngineError(400, "invalid_query", `Query parameter ${key} must be a safe integer`);
  }
  return value;
}

function queryBool(raw: string, key: string): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new EngineError(400, "invalid_query", `Query parameter ${key} must be true or false`);
}

const queryString: QueryCoercer = (raw) => raw;
const queryOptionalNonEmptyString: QueryCoercer = (raw) => (raw.length > 0 ? raw : undefined);

function parseQueryWithSchema<S extends Schema>(
  url: URL,
  schema: S,
  fields: Readonly<Record<keyof Static<S> & string, QueryCoercer>>,
): Static<S> {
  const candidate: Record<string, unknown> = {};
  for (const [key, parseField] of Object.entries(fields) as [string, QueryCoercer][]) {
    const raw = url.searchParams.get(key);
    if (raw === null) continue;
    const parsed = parseField(raw, key);
    if (parsed !== undefined) candidate[key] = parsed;
  }
  return parseQueryParams(schema, candidate);
}

function parsePositiveInt(raw: string, label: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new EngineError(400, "invalid_query", `${label} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new EngineError(400, "invalid_query", `${label} must be a positive safe integer`);
  }
  return value;
}

export type { StreamTaskQuery };

export function parseEntriesQuery(url: URL): ListEntriesParams {
  return parseQueryWithSchema(url, EntriesQuerySchema, {
    order: queryString,
    limit: queryInt,
    minEntryId: queryInt,
    maxEntryId: queryInt,
    cursor: queryString,
  });
}

export function parseListTasksQuery(url: URL): ListTasksOptions {
  return parseQueryWithSchema(url, ListTasksQuerySchema, {
    status: queryString,
    limit: queryInt,
  });
}

export function parseTicketEventsQuery(url: URL): TicketEventsQuery {
  return parseQueryWithSchema(url, TicketEventsQuerySchema, {
    before: queryInt,
    limit: queryInt,
  });
}

export function parseProjectEventsAfter(
  url: URL,
  lastEventId: string | undefined,
): number | undefined {
  const query = parseQueryWithSchema(url, ProjectEventsQuerySchema, { after: queryInt });
  if (query.after !== undefined) return query.after;
  if (lastEventId === undefined || !/^\d+$/.test(lastEventId)) return undefined;
  return Number(lastEventId);
}

const TASK_STREAM_QUERY_COERCERS = {
  mode: queryString,
  bytes: queryInt,
  sinceBytes: queryInt,
} as const;

export function parseReadTaskQuery(url: URL): OutputReadOptions {
  return parseQueryWithSchema(url, ReadTaskQuerySchema, {
    ...TASK_STREAM_QUERY_COERCERS,
    endByte: queryInt,
    filter: queryString,
    contextLines: queryInt,
  });
}

export function parseStreamTaskQuery(url: URL): StreamTaskQuery {
  return parseQueryWithSchema(url, StreamTaskQuerySchema, TASK_STREAM_QUERY_COERCERS);
}

export function parseModelsQuery(url: URL): {
  readonly provider?: string;
  readonly available?: boolean;
} {
  return parseQueryWithSchema(url, ModelsQuerySchema, {
    provider: queryOptionalNonEmptyString,
    available: queryBool,
  });
}

export function parseProjectFilesQuery(url: URL): ProjectFilesQuery {
  return parseQueryWithSchema(url, ProjectFilesQuerySchema, {
    q: queryString,
    workspace: queryInt,
    limit: queryInt,
  });
}

export function parseProjectFileTreeQuery(url: URL): ProjectFileTreeQuery {
  return parseQueryWithSchema(url, ProjectFileTreeQuerySchema, {
    workspace: queryInt,
    refresh: queryBool,
  });
}

export function parseListDirectoriesQuery(url: URL): ListDirectoriesQuery {
  return parseQueryWithSchema(url, ListDirectoriesQuerySchema, {
    path: queryString,
    q: queryString,
    limit: queryInt,
  });
}

const ExportConfigQuerySchema = obj({
  includeSecrets: opt(bool()),
});

export function parseExportConfigQuery(url: URL): { readonly includeSecrets: boolean } {
  const parsed = parseQueryWithSchema(url, ExportConfigQuerySchema, {
    includeSecrets: queryBool,
  });
  return { includeSecrets: parsed.includeSecrets === true };
}

const MemorySearchQuerySchema = obj({
  q: opt(str()),
  order: opt(MemorySearchOrderSchema),
  before: opt(int({ minimum: 0 })),
  snapshot: opt(int({ minimum: 0 })),
  offset: opt(int({ minimum: 0 })),
  limit: opt(int({ minimum: 1, maximum: 50 })),
  kind: opt(MemoryLeafKindSchema),
  tool: opt(str({ minLength: 1 })),
  since: opt(str()),
  until: opt(str()),
  match: opt(oneOf(["all", "any"])),
});

function queryTimeBound(key: "since" | "until", raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const bound = parseTimeBound(raw, key);
  if (bound === undefined) {
    throw new EngineError(
      400,
      "invalid_query",
      `Query parameter ${key} must be an ISO date, datetime or epoch ms`,
    );
  }
  return bound;
}

export function parseMemorySearchQuery(
  url: URL,
): ProjectMemorySearchOptions & { readonly q: string } {
  const parsed = parseQueryWithSchema(url, MemorySearchQuerySchema, {
    q: queryString,
    order: queryString,
    before: queryInt,
    snapshot: queryInt,
    offset: queryInt,
    limit: queryInt,
    kind: queryString,
    tool: queryString,
    since: queryString,
    until: queryString,
    match: queryString,
  });
  const since = queryTimeBound("since", parsed.since);
  const until = queryTimeBound("until", parsed.until);
  if (since !== undefined && until !== undefined && since > until) {
    throw new EngineError(
      400,
      "invalid_query",
      "Query parameter since must not be later than until",
    );
  }
  return {
    q: parsed.q ?? "",
    ...(parsed.order === undefined ? {} : { order: parsed.order }),
    ...(parsed.before === undefined ? {} : { before: parsed.before }),
    ...(parsed.snapshot === undefined ? {} : { snapshot: parsed.snapshot }),
    ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
    ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    ...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
    ...(parsed.tool === undefined ? {} : { tool: parsed.tool }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(parsed.match === undefined ? {} : { match: parsed.match }),
  };
}

export function parseWindowParams(url: URL, req: IncomingMessage): ConversationWindow | undefined {
  const query = parseQueryWithSchema(url, WindowQuerySchema, {
    from: queryInt,
    min: queryInt,
    max: queryInt,
  });
  const lastEventIdRaw = req.headers["last-event-id"];
  const lastEventId = typeof lastEventIdRaw === "string" ? lastEventIdRaw.trim() : undefined;

  let from = query.from as EntryId | undefined;
  if (from === undefined && lastEventId !== undefined && lastEventId.length > 0) {
    const parsedId = parsePositiveInt(lastEventId, "Header Last-Event-ID");
    from = (parsedId + 1) as EntryId;
  }

  const effectiveMin = query.min ?? 50;
  if (query.max !== undefined && query.max < effectiveMin) {
    throw new EngineError(
      400,
      "invalid_query",
      `Query parameter max (${query.max}) must be >= min (${effectiveMin})`,
    );
  }

  if (from === undefined && query.min === undefined && query.max === undefined) return undefined;
  return {
    ...(from === undefined ? {} : { from }),
    ...(query.min === undefined ? {} : { min: query.min }),
    ...(query.max === undefined ? {} : { max: query.max }),
  };
}

function parseNonEmptySegment(raw: string, label: string): string {
  if (raw.trim().length === 0) {
    throw new EngineError(400, "invalid_request", `${label} must not be empty`);
  }
  return raw;
}

type PathParams = {
  readonly projectId: string;
  readonly workspace: string;
  readonly filePath: string;
  readonly date: string;
  readonly ticketId: string;
  readonly inboxId: InboxId;
  readonly providerId: string;
  readonly modelId: string;
  readonly sessionId: string;
  readonly serverName: string;
  readonly taskId: string;
  readonly span: string;
  readonly blobId: string;
};

const PATH_PARAM_PARSERS: { readonly [K in keyof PathParams]: (raw: string) => PathParams[K] } = {
  projectId: (raw) => parseWithSchema(ProjectIdSchema, raw, "projectId"),
  workspace: (raw) => raw,
  filePath: (raw) => raw,
  date: (raw) => parseWithSchema(TodayDateSchema, raw, "date"),
  ticketId: (raw) => parseNonEmptySegment(raw, "ticketId"),
  inboxId: (raw) => parseWithSchema(InboxIdSchema, raw, "inboxId"),
  providerId: (raw) => parseNonEmptySegment(raw, "providerId"),
  modelId: (raw) => parseNonEmptySegment(raw, "modelId"),
  sessionId: (raw) => parseNonEmptySegment(raw, "sessionId"),
  serverName: (raw) => parseNonEmptySegment(raw, "serverName"),
  taskId: (raw) => parseNonEmptySegment(raw, "taskId"),
  span: (raw) => parseNonEmptySegment(raw, "span"),
  blobId: (raw) => {
    if (!isBlobId(raw)) throw new EngineError(400, "invalid_request", "Invalid blob ID");
    return raw;
  },
};

type ParamName<Path extends string> = Path extends `${infer Part}/${infer Rest}`
  ? ParamName<Part> | ParamName<Rest>
  : Path extends `:${infer Name}` | `*${infer Name}`
    ? Name
    : never;

type ParamKeys<Path extends string> = ParamName<Path> & keyof PathParams;

type OptionalParamKeys<Path extends string> = {
  [K in ParamKeys<Path>]: Path extends infer Branch
    ? Branch extends string
      ? K extends ParamName<Branch>
        ? never
        : K
      : never
    : never;
}[ParamKeys<Path>];

type RequiredParamKeys<Path extends string> = Exclude<ParamKeys<Path>, OptionalParamKeys<Path>>;

export type PathParamsFor<Path extends string> = {
  readonly [K in RequiredParamKeys<Path>]: PathParams[K];
} & {
  readonly [K in OptionalParamKeys<Path>]?: PathParams[K];
};

type RouteContext<Path extends string> = {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly params: PathParamsFor<Path>;
};

export type Route = {
  readonly method: string;
  readonly pattern: readonly string[];
  readonly handle: (context: RouteContext<string>) => Promise<void> | void;
};

export function route<Path extends string>(
  method: string,
  path: Path,
  handle: (context: RouteContext<Path>) => Promise<void> | void,
): Route {
  return {
    method,
    pattern: path.split("/").filter((part) => part.length > 0),
    handle: handle as Route["handle"],
  };
}

export function prefixedRoute<Prefix extends string, Suffix extends string>(
  method: string,
  prefix: Prefix,
  suffix: Suffix,
  handle: (context: RouteContext<`${Prefix}${Suffix}`>) => Promise<void> | void,
): Route {
  return route(method, `${prefix}${suffix}`, handle);
}

type TrieNode = {
  readonly children: Map<string, TrieNode>;
  paramChild?: { readonly name: string; readonly node: TrieNode };
  wildcardChild?: TrieNode;
  readonly routes: Map<string, Route>;
};

export type RouteTrieMatch = {
  readonly methods: ReadonlyMap<string, Route>;
  readonly allowHeader: string;
};

function createTrieNode(): TrieNode {
  return { children: new Map(), routes: new Map() };
}

export class RouteTrie {
  readonly #root: TrieNode = createTrieNode();

  constructor(routes: readonly Route[] = []) {
    for (const entry of routes) {
      this.add(entry);
    }
  }

  add(entry: Route): void {
    let node = this.#root;
    for (const [index, part] of entry.pattern.entries()) {
      if (part.startsWith("*")) {
        if (index !== entry.pattern.length - 1) throw new Error("Wildcard must end its route");
        node.wildcardChild ??= createTrieNode();
        node = node.wildcardChild;
      } else if (part.startsWith(":")) {
        const name = part.slice(1);
        if (node.paramChild === undefined) {
          node.paramChild = { name, node: createTrieNode() };
        } else if (node.paramChild.name !== name) {
          throw new Error(
            `Conflicting param names ":${node.paramChild.name}" and ":${name}" at same route position`,
          );
        }
        node = node.paramChild.node;
      } else {
        let child = node.children.get(part);
        if (child === undefined) {
          child = createTrieNode();
          node.children.set(part, child);
        }
        node = child;
      }
    }
    if (node.routes.has(entry.method)) {
      throw new Error(`Duplicate route: ${entry.method} /${entry.pattern.join("/")}`);
    }
    node.routes.set(entry.method, entry);
  }

  matchPath(segments: readonly string[]): RouteTrieMatch | undefined {
    const node = this.#matchNode(this.#root, segments, 0);
    if (node === undefined || node.routes.size === 0) return undefined;
    return {
      methods: node.routes,
      get allowHeader() {
        return [...node.routes.keys()].join(", ");
      },
    };
  }

  #matchNode(node: TrieNode, segments: readonly string[], index: number): TrieNode | undefined {
    if (index === segments.length) {
      return node.routes.size > 0 ? node : undefined;
    }
    const segment = segments[index];
    if (segment === undefined) return undefined;

    const staticChild = node.children.get(segment);
    if (staticChild !== undefined) {
      const matched = this.#matchNode(staticChild, segments, index + 1);
      if (matched !== undefined) return matched;
    }

    if (node.paramChild !== undefined) {
      const matched = this.#matchNode(node.paramChild.node, segments, index + 1);
      if (matched !== undefined) return matched;
    }

    return node.wildcardChild;
  }
}

export function parsePathParams(
  pattern: readonly string[],
  segments: readonly string[],
): RouteContext<string>["params"] {
  const params: Record<string, unknown> = {};
  pattern.forEach((part, index) => {
    if (part.startsWith("*")) {
      const tail = segments.slice(index);
      if (tail.some((segment) => /[\\/]/.test(segment) || segment === "." || segment === "..")) {
        throw new EngineError(400, "invalid_path", "Invalid workspace file path");
      }
      params[part.slice(1)] = tail.join("/");
      return;
    }
    if (!part.startsWith(":")) return;
    const name = part.slice(1) as keyof PathParams;
    params[name] = PATH_PARAM_PARSERS[name](segments[index] ?? "");
  });
  return params;
}
