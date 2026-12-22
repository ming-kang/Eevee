import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { errorCode, errorMessage } from "@eevee/agent";
import { logOperation } from "@eevee/core";
import { API_PREFIX } from "@eevee/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import type { Engine } from "./engine.ts";
import { EngineError, toCodedError } from "./engine-error.ts";
import { parsePathParams, pathSegments, RouteTrie, sendApiError } from "./http-io.ts";
import { createEngineRoutes } from "./http-routes.ts";
import {
  createStaticAssetHandler,
  resolveDefaultWebDistDir,
  type StaticAssetHandler,
} from "./http-static.ts";
import { createStreamRoutes } from "./http-streams.ts";
import { LiveStream } from "./live-stream.ts";

const MAX_CLIENT_FRAME_BYTES = 1024;

type EngineHttpServerOptions = {
  readonly host?: string;
  readonly port?: number;
  readonly webDistDir?: string | false;
};

export type EngineHttpServer = {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
};

const CLIENT_DISCONNECT_CODES = new Set([
  "ERR_STREAM_PREMATURE_CLOSE",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
]);

function isClientDisconnect(req: IncomingMessage, res: ServerResponse, error: unknown): boolean {
  if (!res.headersSent || res.writableFinished) return false;
  if (!req.aborted && !res.destroyed && !req.socket?.destroyed) return false;
  return CLIENT_DISCONNECT_CODES.has(errorCode(error) ?? "");
}

function sendRouteNotFound(res: ServerResponse): void {
  sendApiError(res, new EngineError("route_not_found", "Route not found"));
}

function invalidUrl(error: unknown): EngineError {
  return new EngineError("invalid_request", "Malformed request URL", {
    detail: errorMessage(error),
  });
}

function isApiPath({ pathname }: URL): boolean {
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

function apiSegments({ pathname }: URL): string[] {
  try {
    return pathSegments(pathname.slice(API_PREFIX.length)).map((part) => decodeURIComponent(part));
  } catch (error) {
    throw invalidUrl(error);
  }
}

export async function startEngineHttpServer(
  engine: Engine,
  options: EngineHttpServerOptions,
): Promise<EngineHttpServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error(`Engine HTTP server only binds to 127.0.0.1 (refused host "${host}")`);
  }
  const requestedPort = options.port ?? 0;
  const openStreams = new Set<LiveStream>();
  let closing = false;
  let boundPort = requestedPort;

  const resolvedWebDist =
    options.webDistDir === false ? undefined : (options.webDistDir ?? resolveDefaultWebDistDir());
  const staticHandler: StaticAssetHandler | undefined =
    resolvedWebDist === undefined ? undefined : createStaticAssetHandler(resolvedWebDist);

  const routes = new RouteTrie(createEngineRoutes(engine));
  const streamRoutes = new RouteTrie(createStreamRoutes(engine));
  const authority = () => `${host}:${boundPort}`;

  function requestUrl(req: IncomingMessage): URL {
    try {
      return new URL(req.url ?? "/", `http://${host}`);
    } catch (error) {
      throw invalidUrl(error);
    }
  }

  function mayOpenStream({ headers }: IncomingMessage): boolean {
    return (
      headers.upgrade?.toLowerCase() === "websocket" &&
      headers.host === authority() &&
      (headers.origin === undefined || headers.origin === `http://${authority()}`)
    );
  }

  async function handleStream(req: IncomingMessage, socket: WebSocket): Promise<void> {
    const stream = new LiveStream(socket);
    openStreams.add(stream);
    stream.defer(() => {
      openStreams.delete(stream);
    });
    let route: string | undefined;
    try {
      await stream.run(() => {
        if (closing) throw new EngineError("engine_closed", "Engine is closing");
        const url = requestUrl(req);
        const segments = isApiPath(url) ? apiSegments(url) : [];
        const matched = streamRoutes.matchPath(segments)?.methods.get("GET");
        if (matched === undefined) throw new EngineError("route_not_found", "Route not found");
        route = `/${matched.pattern.join("/")}`;
        return matched.open({ stream, url, params: parsePathParams(matched.pattern, segments) });
      });
    } catch (error) {
      if (stream.ended) return;
      const coded = toCodedError(error);
      const details = route === undefined ? {} : { route };
      if (coded.status >= 500) logOperation("http.error", { status: coded.status, ...details });
      if (coded.code === "internal_error") logOperation("http.unhandled_error", details);
      stream.fail(coded);
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let route: string | undefined;
    res.once("finish", () => {
      if (res.statusCode >= 500) {
        logOperation("http.error", {
          status: res.statusCode,
          ...(route === undefined ? {} : { route }),
        });
      }
    });
    if (closing) {
      sendApiError(res, new EngineError("engine_closed", "Engine is closing"));
      return;
    }

    const origin = req.headers.origin;
    const rejectCrossOrigin = () =>
      sendApiError(
        res,
        new EngineError(
          "cross_origin",
          `Cross-origin request rejected. Open Eevee at http://${authority()}`,
        ),
      );
    if (req.headers.host !== authority()) {
      rejectCrossOrigin();
      return;
    }

    let url: URL;
    try {
      url = requestUrl(req);
    } catch (error) {
      sendApiError(res, toCodedError(error));
      return;
    }

    const method = req.method ?? "GET";

    if (!isApiPath(url)) {
      if (origin !== undefined && origin !== `http://${authority()}`) {
        rejectCrossOrigin();
        return;
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        sendRouteNotFound(res);
        return;
      }
      try {
        if (staticHandler !== undefined && (method === "GET" || method === "HEAD")) {
          if (await staticHandler.serve(req, res, url.pathname)) return;
        }
        sendRouteNotFound(res);
      } catch (error) {
        if (isClientDisconnect(req, res, error)) {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        logOperation("http.unhandled_error", { reason: "static_asset" });
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        sendApiError(res, toCodedError(error));
      }
      return;
    }

    let segments: string[];
    try {
      segments = apiSegments(url);
    } catch (error) {
      sendApiError(res, toCodedError(error));
      return;
    }

    const isSandboxAsset =
      method === "GET" &&
      origin === "null" &&
      segments[0] === "projects" &&
      segments[2] === "files" &&
      segments[3] === "serve" &&
      /^~[a-f0-9]{64}$/.test(segments[5] ?? "") &&
      segments.length >= 7;
    if (origin !== undefined && origin !== `http://${authority()}` && !isSandboxAsset) {
      rejectCrossOrigin();
      return;
    }

    try {
      const routeMatch = routes.matchPath(segments);
      if (routeMatch === undefined) {
        sendRouteNotFound(res);
        return;
      }

      const matched = routeMatch.methods.get(method);
      if (matched === undefined) {
        sendApiError(res, new EngineError("method_not_allowed", `Method ${method} not allowed`), {
          Allow: routeMatch.allowHeader,
        });
        return;
      }
      route = `/${matched.pattern.join("/")}`;
      const params = parsePathParams(matched.pattern, segments);
      await matched.handle({ req, res, url, params });
    } catch (error) {
      if (res.headersSent) {
        if (!isClientDisconnect(req, res, error)) {
          logOperation("http.unhandled_error", { ...(route === undefined ? {} : { route }) });
        }
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      const coded = toCodedError(error);
      if (coded.code === "internal_error")
        logOperation("http.unhandled_error", { ...(route === undefined ? {} : { route }) });
      sendApiError(
        res,
        coded,
        coded.code === "request_too_large" ? { Connection: "close" } : undefined,
      );
    }
  }

  const server = createServer({ shouldUpgradeCallback: mayOpenStream }, (req, res) => {
    void handleRequest(req, res).catch(() => {
      logOperation("http.unhandled_error", { reason: "request_handler" });
      res.destroy();
    });
  });
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: MAX_CLIENT_FRAME_BYTES,
  });
  server.on("upgrade", (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (webSocket) => void handleStream(req, webSocket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Expected TCP address for Engine HTTP server");
  }
  boundPort = address.port;
  logOperation("engine.listen", { port: boundPort });
  const url = `http://${host}:${boundPort}`;

  let closePromise: Promise<void> | undefined;
  return {
    server,
    host,
    port: boundPort,
    url,
    close: () => {
      closePromise ??= (async () => {
        closing = true;
        await Promise.allSettled([...openStreams].map((stream) => stream.shutdown()));
        server.closeIdleConnections?.();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error !== undefined && error !== null) reject(error);
            else resolve();
          });
        });
      })();
      return closePromise;
    },
  };
}
