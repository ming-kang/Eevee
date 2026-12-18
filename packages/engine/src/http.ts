import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { errorMessage } from "@eevee/agent";
import { logOperation } from "@eevee/core";
import { API_PREFIX } from "@eevee/protocol";
import { createDirectoryPicker, type DirectoryPicker } from "./directory-picker.ts";
import type { Engine } from "./engine.ts";
import { EngineError, toEngineError } from "./engine-error.ts";
import { parsePathParams, RouteTrie, sendApiError, sendMethodNotAllowed } from "./http-io.ts";
import { createEngineRoutes } from "./http-routes.ts";
import { createSseStreamHandlers } from "./http-sse.ts";
import {
  createStaticAssetHandler,
  resolveDefaultWebDistDir,
  type StaticAssetHandler,
} from "./http-static.ts";

type EngineHttpServerOptions = {
  readonly host?: string;
  readonly port?: number;
  readonly webDistDir?: string | false;
  readonly directoryPicker?: DirectoryPicker;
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
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && CLIENT_DISCONNECT_CODES.has(code);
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
  const activeClosers = new Set<() => Promise<void>>();
  let closing = false;
  let boundPort = requestedPort;

  const directoryPicker = options.directoryPicker ?? createDirectoryPicker();
  const resolvedWebDist =
    options.webDistDir === false ? undefined : (options.webDistDir ?? resolveDefaultWebDistDir());
  const staticHandler: StaticAssetHandler | undefined =
    resolvedWebDist === undefined ? undefined : createStaticAssetHandler(resolvedWebDist);

  const streams = createSseStreamHandlers({
    engine,
    isClosing: () => closing,
    trackCloser: (closer) => {
      activeClosers.add(closer);
      return () => activeClosers.delete(closer);
    },
  });

  const routeTrie = new RouteTrie(createEngineRoutes(engine, { streams, directoryPicker }));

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
      sendApiError(res, 503, { code: "engine_closed", message: "Engine is closing" });
      return;
    }

    const authority = `${host}:${boundPort}`;
    const origin = req.headers.origin;
    if (req.headers.host !== authority) {
      sendApiError(res, 403, { code: "cross_origin", message: "Cross-origin request rejected" });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${host}`);
    } catch (error) {
      sendApiError(res, 400, {
        code: "invalid_url",
        message: "Malformed request URL",
        detail: errorMessage(error),
      });
      return;
    }

    const method = req.method ?? "GET";
    const isApiPath = url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`);

    if (!isApiPath) {
      if (origin !== undefined && origin !== `http://${authority}`) {
        sendApiError(res, 403, { code: "cross_origin", message: "Cross-origin request rejected" });
        return;
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        sendApiError(res, 400, {
          code: "incompatible_protocol",
          message: `Incompatible API protocol. Update your client to use ${API_PREFIX}.`,
        });
        return;
      }
      try {
        if (staticHandler !== undefined && (method === "GET" || method === "HEAD")) {
          if (await staticHandler.serve(req, res, url.pathname)) return;
        }
        sendApiError(res, 404, { code: "not_found", message: "Route not found" });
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
        sendApiError(res, 500, {
          code: "internal_error",
          message: errorMessage(error),
        });
      }
      return;
    }

    let segments: string[];
    try {
      segments = url.pathname
        .slice(API_PREFIX.length)
        .split("/")
        .filter((part) => part.length > 0)
        .map((part) => decodeURIComponent(part));
    } catch (error) {
      sendApiError(res, 400, {
        code: "invalid_url",
        message: "Malformed request URL",
        detail: errorMessage(error),
      });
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
    if (origin !== undefined && origin !== `http://${authority}` && !isSandboxAsset) {
      sendApiError(res, 403, { code: "cross_origin", message: "Cross-origin request rejected" });
      return;
    }

    try {
      const routeMatch = routeTrie.matchPath(segments);
      if (routeMatch === undefined) {
        sendApiError(res, 404, { code: "not_found", message: "Route not found" });
        return;
      }

      const matched = routeMatch.methods.get(method);
      if (matched === undefined) {
        sendMethodNotAllowed(res, method, routeMatch.allowHeader);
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
      if (error instanceof EngineError) {
        const extra = error.code === "payload_too_large" ? { Connection: "close" } : undefined;
        sendApiError(res, error.status, error.toApiError(), extra);
        return;
      }
      const mapped = toEngineError(error);
      if (mapped instanceof EngineError) {
        sendApiError(res, mapped.status, mapped.toApiError());
        return;
      }
      logOperation("http.unhandled_error", { ...(route === undefined ? {} : { route }) });
      sendApiError(res, 500, {
        code: "internal_error",
        message: errorMessage(error),
      });
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      logOperation("http.unhandled_error", { reason: "request_handler" });
      res.destroy();
    });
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
        await Promise.allSettled([...activeClosers].map((closeStream) => closeStream()));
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
