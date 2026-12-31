import { isUtf8 } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { ConversationWindow, EntryId } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, type Schema, type Static } from "@earendil-works/pi-schema";
import { errorMessage } from "@eevee/agent";
import type { OutputReadOptions } from "@eevee/core";
import {
  AssetIdSchema,
  BackgroundTaskId,
  type CodedError,
  type EntriesQuery,
  EntriesQuerySchema,
  type FileThreadsQuery,
  FileThreadsQuerySchema,
  formatValidationErrors,
  type ListDirectoriesQuery,
  ListDirectoriesQuerySchema,
  ListTasksQuerySchema,
  MAX_ASSET_BYTES,
  ModelsQuerySchema,
  type ProjectDirectoryQuery,
  ProjectDirectoryQuerySchema,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectFileTreeQuery,
  ProjectFileTreeQuerySchema,
  type ProjectHistoryCursor,
  ProjectHistoryCursorSchema,
  ProjectId,
  parseWithSchema,
  QuestionId,
  ReadTaskQuerySchema,
  type ResolveProjectFileQuery,
  ResolveProjectFileQuerySchema,
  type RouterCalendarQuery,
  RouterCalendarQuerySchema,
  type RouterTurnsQuery,
  RouterTurnsQuerySchema,
  type SearchTicketsQuery,
  SearchTicketsQuerySchema,
  type StreamTaskQuery,
  StreamTaskQuerySchema,
  TicketId,
  type TicketMentionsQuery,
  TicketMentionsQuerySchema,
  type TreeQuery,
  TreeQuerySchema,
  UploadAssetRequestSchema,
  validateTaskReadOptions,
  validateWithSchema,
  WindowQuerySchema,
  WorkerId,
  WorkerMessagesQuerySchema,
} from "@eevee/protocol";
import { isBlobId } from "./conversation-blobs.ts";
import { EngineError } from "./engine-error.ts";
import type { LiveStream } from "./live-stream.ts";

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
  error: CodedError,
  extraHeaders?: Record<string, string>,
): void {
  sendJson(res, error.status, error.toApiError(), extraHeaders);
}

function requestTooLarge(maxBytes: number): EngineError {
  return new EngineError("request_too_large", `Request body exceeds ${maxBytes} bytes`, {
    params: { limitMb: Math.floor(maxBytes / (1024 * 1024)) },
  });
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      throw requestTooLarge(maxBytes);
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

  if (tooLarge) throw requestTooLarge(maxBytes);

  return Buffer.concat(chunks);
}

async function readRawBodyText(req: IncomingMessage, maxBytes?: number): Promise<string> {
  return (await readRawBody(req, maxBytes)).toString("utf8").trim();
}

export async function readUtf8Body(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const body = await readRawBody(req, maxBytes);
  if (!isUtf8(body)) {
    throw new EngineError("invalid_request", "Workspace file body must be UTF-8");
  }
  return body;
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new EngineError("invalid_request", "Malformed JSON request body", {
      detail: errorMessage(error),
    });
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  const text = await readRawBodyText(req, maxBytes);
  if (text.length === 0) {
    throw new EngineError("invalid_request", "Request body must not be empty");
  }
  return parseJsonBody(text);
}

export async function readOptionalJsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await readRawBodyText(req);
  return text.length === 0 ? {} : parseJsonBody(text);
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
    throw new EngineError("invalid_request", `Query parameter ${key} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new EngineError("invalid_request", `Query parameter ${key} must be a safe integer`);
  }
  return value;
}

function queryBool(raw: string, key: string): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new EngineError("invalid_request", `Query parameter ${key} must be true or false`);
}

const queryString: QueryCoercer = (raw) => raw;
const queryOptionalNonEmptyString: QueryCoercer = (raw) => (raw.length > 0 ? raw : undefined);

export function workspaceSelector(query: URLSearchParams): string | null {
  const keys = query.getAll("workspace");
  if (keys.length > 1 || keys[0] === "")
    throw new EngineError("invalid_request", "Expected a single non-empty workspace key");
  return keys[0] ?? null;
}

function parseQueryWithSchema<S extends Schema>(
  url: URL,
  schema: S,
  fields: Readonly<Record<keyof Static<S> & string, QueryCoercer>>,
): Static<S> {
  const candidate: Record<string, unknown> = {};
  for (const [key, parseField] of Object.entries(fields) as [string, QueryCoercer][]) {
    const raw =
      key === "workspace" ? workspaceSelector(url.searchParams) : url.searchParams.get(key);
    if (raw === null) continue;
    const parsed = parseField(raw, key);
    if (parsed !== undefined) candidate[key] = parsed;
  }
  const checked = validateWithSchema(schema, candidate);
  if (!checked.ok) {
    throw new EngineError(
      "invalid_request",
      `Invalid query parameters: ${formatValidationErrors(checked.errors)}`,
    );
  }
  return checked.value;
}

export type { StreamTaskQuery };

export function parseUploadQuery(url: URL) {
  const fields = {
    requestId: queryString,
    name: queryString,
    mimeType: queryString,
    size: queryInt,
  };
  validateQueryKeys(url, fields);
  const size = url.searchParams.get("size");
  if (size !== null && queryInt(size, "size") > MAX_ASSET_BYTES)
    throw new EngineError("attachment_too_large", "Upload too large", {
      params: {
        name: url.searchParams.get("name") ?? "file",
        limitMb: MAX_ASSET_BYTES / 1_000_000,
      },
    });
  return parseQueryWithSchema(url, UploadAssetRequestSchema, fields);
}

export function parseEntriesQuery(url: URL): EntriesQuery {
  return parseQueryWithSchema(url, EntriesQuerySchema, {
    order: queryString,
    limit: queryInt,
    minEntryId: queryInt,
    maxEntryId: queryInt,
    cursor: queryString,
  });
}

export function parseListTasksQuery(url: URL) {
  return parseQueryWithSchema(url, ListTasksQuerySchema, { status: queryString, limit: queryInt });
}

export function parseSearchTicketsQuery(url: URL): SearchTicketsQuery {
  return parseQueryWithSchema(url, SearchTicketsQuerySchema, { q: queryString, limit: queryInt });
}

export function parseTicketMentionsQuery(url: URL): TicketMentionsQuery {
  return parseQueryWithSchema(url, TicketMentionsQuerySchema, {
    before: queryInt,
    limit: queryInt,
  });
}

const TASK_STREAM_QUERY_COERCERS = {
  mode: queryString,
  bytes: queryInt,
  sinceBytes: queryInt,
} as const;

export function parseReadTaskQuery(url: URL): OutputReadOptions {
  const query = parseQueryWithSchema(url, ReadTaskQuerySchema, {
    ...TASK_STREAM_QUERY_COERCERS,
    endByte: queryInt,
    filter: queryString,
    contextLines: queryInt,
  });
  try {
    validateTaskReadOptions(query);
  } catch (error) {
    throw new EngineError("invalid_request", errorMessage(error));
  }
  return query;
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
    workspace: queryString,
    limit: queryInt,
  });
}

export function parseResolveProjectFileQuery(url: URL): ResolveProjectFileQuery {
  const fields = {
    path: queryString,
    workspace: queryString,
    origin: (raw: string) => {
      try {
        return JSON.parse(raw);
      } catch {
        throw new EngineError("invalid_request", "Invalid file origin");
      }
    },
    diff: queryBool,
  };
  validateQueryKeys(url, fields);
  const ref = parseQueryWithSchema(url, ResolveProjectFileQuerySchema, fields);
  if (!ref.path && !ref.workspace)
    throw new EngineError("invalid_request", "A workspace root needs a key");
  return ref;
}

export function parseProjectDirectoryQuery(url: URL): ProjectDirectoryQuery {
  const fields = {
    workspace: queryString,
    binding: queryInt,
    path: queryString,
    cursor: queryString,
  };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, ProjectDirectoryQuerySchema, fields);
}

export function parseProjectFileTreeQuery(url: URL): ProjectFileTreeQuery {
  return parseQueryWithSchema(url, ProjectFileTreeQuerySchema, {
    workspace: queryString,
    refresh: queryBool,
  });
}

export function validateQueryKeys(url: URL, fields: Readonly<Record<string, QueryCoercer>>): void {
  for (const key of url.searchParams.keys()) {
    if (!Object.hasOwn(fields, key) || url.searchParams.getAll(key).length > 1) {
      throw new EngineError("invalid_request", `Unknown or duplicate query parameter ${key}`);
    }
  }
}

export function parseFileThreadsQuery(url: URL): FileThreadsQuery {
  const fields = { path: queryString, workspace: queryString };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, FileThreadsQuerySchema, fields);
}

export function parseWorkerMessagesQuery(url: URL) {
  const fields = { index: queryInt, entryId: queryInt, limit: queryInt, includeBody: queryBool };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, WorkerMessagesQuerySchema, fields);
}

export function parseRouterTurnsQuery(url: URL): RouterTurnsQuery {
  const fields = { turn: queryInt, entryId: queryInt, limit: queryInt };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, RouterTurnsQuerySchema, fields);
}

const treeFilters = {
  mode: queryString,
  source: queryString,
  marked: queryBool,
  query: queryString,
};
export function parseRouterCalendarQuery(url: URL): RouterCalendarQuery {
  const fields = { ...treeFilters, month: queryString };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, RouterCalendarQuerySchema, fields);
}

export function parseTreeQuery(url: URL): TreeQuery {
  const fields = {
    ...treeFilters,
    date: queryString,
    before: queryInt,
    after: queryInt,
    around: queryInt,
    limit: queryInt,
  };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, TreeQuerySchema, fields);
}

export function parseProjectHistoryQuery(url: URL): ProjectHistoryCursor {
  const fields = { tickets: queryInt };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, ProjectHistoryCursorSchema, fields);
}

export function parseListDirectoriesQuery(url: URL): ListDirectoriesQuery {
  const fields = {
    mode: queryString,
    offset: queryInt,
    sort: queryString,
    order: queryString,
    inspect: queryBool,
    path: queryString,
    q: queryString,
    limit: queryInt,
  };
  validateQueryKeys(url, fields);
  return parseQueryWithSchema(url, ListDirectoriesQuerySchema, fields);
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

export function parseWindowParams(url: URL): ConversationWindow | undefined {
  const query = parseQueryWithSchema(url, WindowQuerySchema, {
    from: queryInt,
    min: queryInt,
    max: queryInt,
  });
  const from = query.from as EntryId | undefined;
  const effectiveMin = query.min ?? 50;
  if (query.max !== undefined && query.max < effectiveMin) {
    throw new EngineError(
      "invalid_request",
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
    throw new EngineError("invalid_request", `${label} must not be empty`);
  }
  return raw;
}

type PathParams = {
  readonly projectId: ProjectId;
  readonly workspace: string;
  readonly filePath: string;
  readonly ticketId: TicketId;
  readonly workerId: WorkerId;
  readonly questionId: QuestionId;
  readonly providerId: string;
  readonly modelId: string;
  readonly sessionId: string;
  readonly serverName: string;
  readonly taskId: BackgroundTaskId;
  readonly blobId: string;
  readonly assetId: string;
  readonly entryId: number;
};

const PATH_PARAM_PARSERS: { readonly [K in keyof PathParams]: (raw: string) => PathParams[K] } = {
  projectId: (raw) => parseWithSchema(ProjectId.schema, raw, "projectId"),
  workspace: (raw) => raw,
  filePath: (raw) => raw,
  ticketId: (raw) => parseWithSchema(TicketId.schema, raw, "ticketId"),
  workerId: (raw) => parseWithSchema(WorkerId.schema, raw, "workerId"),
  questionId: (raw) => parseWithSchema(QuestionId.schema, raw, "questionId"),
  providerId: (raw) => parseNonEmptySegment(raw, "providerId"),
  modelId: (raw) => parseNonEmptySegment(raw, "modelId"),
  sessionId: (raw) => parseNonEmptySegment(raw, "sessionId"),
  serverName: (raw) => parseNonEmptySegment(raw, "serverName"),
  taskId: (raw) => parseWithSchema(BackgroundTaskId.schema, raw, "taskId"),
  entryId: (raw) =>
    parseWithSchema(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), Number(raw), "entryId"),
  assetId: (raw) => parseWithSchema(AssetIdSchema, raw, "assetId"),
  blobId: (raw) => {
    if (!isBlobId(raw)) throw new EngineError("invalid_request", "Invalid blob ID");
    return raw;
  },
};

type ParamName<Path extends string> = Path extends `${infer Part}/${infer Rest}`
  ? ParamName<Part> | ParamName<Rest>
  : Path extends `:${infer Name}` | `*${infer Name}`
    ? Name
    : never;

export type PathParamsFor<Path extends string> = Path extends string
  ? Pick<PathParams, ParamName<Path> & keyof PathParams>
  : never;

export function pathSegments(path: string): string[] {
  return path.split("/").filter((part) => part.length > 0);
}

type RouteContext<Path extends string> = {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly params: PathParamsFor<Path>;
};

type RouteKey = {
  readonly method: string;
  readonly pattern: readonly string[];
};

export type Route = RouteKey & {
  readonly handle: (context: RouteContext<string>) => Promise<void> | void;
};

export function route<Path extends string>(
  method: string,
  path: Path,
  handle: (context: RouteContext<Path>) => Promise<void> | void,
): Route {
  return { method, pattern: pathSegments(path), handle: handle as Route["handle"] };
}

type StreamContext<Path extends string> = {
  readonly stream: LiveStream;
  readonly url: URL;
  readonly params: PathParamsFor<Path>;
};

export type StreamRoute = RouteKey & {
  readonly open: (context: StreamContext<string>) => Promise<void> | void;
};

export function streamRoute<Path extends string>(
  path: Path,
  open: (context: StreamContext<Path>) => Promise<void> | void,
): StreamRoute {
  return { method: "GET", pattern: pathSegments(path), open: open as StreamRoute["open"] };
}

export function prefixedRoutes<Prefix extends string>(prefix: Prefix) {
  return <Suffix extends string>(
    method: string,
    suffix: Suffix,
    handle: (context: RouteContext<`${Prefix}${Suffix}`>) => Promise<void> | void,
  ): Route => route(method, `${prefix}${suffix}`, handle);
}

type TrieNode<R> = {
  readonly children: Map<string, TrieNode<R>>;
  paramChild?: { readonly name: string; readonly node: TrieNode<R> };
  wildcardChild?: TrieNode<R>;
  readonly routes: Map<string, R>;
};

type RouteTrieMatch<R> = {
  readonly methods: ReadonlyMap<string, R>;
  readonly allowHeader: string;
};

function createTrieNode<R>(): TrieNode<R> {
  return { children: new Map(), routes: new Map() };
}

export class RouteTrie<R extends RouteKey> {
  readonly #root = createTrieNode<R>();

  constructor(routes: readonly R[]) {
    for (const entry of routes) {
      this.add(entry);
    }
  }

  add(entry: R): void {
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

  matchPath(segments: readonly string[]): RouteTrieMatch<R> | undefined {
    const node = this.#matchNode(this.#root, segments, 0);
    if (node === undefined || node.routes.size === 0) return undefined;
    return {
      methods: node.routes,
      get allowHeader() {
        return [...node.routes.keys()].join(", ");
      },
    };
  }

  #matchNode(
    node: TrieNode<R>,
    segments: readonly string[],
    index: number,
  ): TrieNode<R> | undefined {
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
        throw new EngineError("path_outside_workspace", "Invalid workspace file path", {
          params: { path: tail.join("/") },
        });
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
