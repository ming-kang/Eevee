import { existsSync, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".map",
  ".txt",
]);

const GZIP_MIN_BYTES = 1024;
const MAX_CACHED_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_TOTAL_BYTES = 24 * 1024 * 1024;

type CachedStaticFile = {
  readonly mtimeMs: number;
  readonly size: number;
  readonly etag: string;
  readonly contentType: string;
  readonly compressible: boolean;
  readonly raw: Buffer;
  gzip?: Buffer;
};

export type StaticAssetHandler = {
  serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
};

export function resolveDefaultWebDistDir(): string | undefined {
  const candidate = resolve(fileURLToPath(new URL("../../../apps/web/dist", import.meta.url)));
  return existsSync(join(candidate, "index.html")) ? candidate : undefined;
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

function acceptsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  if (typeof accept !== "string") return false;
  return accept.includes("text/html");
}

function acceptsGzip(req: IncomingMessage): boolean {
  const encoding = req.headers["accept-encoding"];
  return typeof encoding === "string" && encoding.includes("gzip");
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const trimmed = header.trim();
  if (trimmed === "*" || trimmed === etag) return true;
  for (const part of trimmed.split(",")) {
    if (part.trim() === etag) return true;
  }
  return false;
}

function weakEtag(info: Pick<Stats, "size" | "mtimeMs">): string {
  return `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
}

export function createStaticAssetHandler(distDir: string): StaticAssetHandler {
  const root = resolve(distDir);
  const indexPath = join(root, "index.html");
  const cache = new Map<string, CachedStaticFile>();
  let cacheBytes = 0;

  const remember = (filePath: string, entry: CachedStaticFile): void => {
    const existing = cache.get(filePath);
    if (existing !== undefined) {
      cacheBytes -= existing.raw.length + (existing.gzip?.length ?? 0);
      cache.delete(filePath);
    }
    const entryBytes = entry.raw.length + (entry.gzip?.length ?? 0);
    if (entryBytes > MAX_CACHED_FILE_BYTES) return;
    while (cacheBytes + entryBytes > MAX_CACHE_TOTAL_BYTES && cache.size > 0) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest !== undefined) cacheBytes -= oldest.raw.length + (oldest.gzip?.length ?? 0);
    }
    cache.set(filePath, entry);
    cacheBytes += entryBytes;
  };

  async function sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    info: Stats,
    cacheControl: string,
  ): Promise<void> {
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const compressible = COMPRESSIBLE_EXTS.has(ext);
    const etag = weakEtag(info);

    if (etagMatches(req.headers["if-none-match"], etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": cacheControl,
        ...(compressible ? { Vary: "Accept-Encoding" } : {}),
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    if (req.method === "HEAD") {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(info.size),
        ETag: etag,
        "Cache-Control": cacheControl,
        ...(compressible ? { Vary: "Accept-Encoding" } : {}),
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    let cached = cache.get(filePath);
    if (cached === undefined || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const raw = await readFile(filePath);
      cached = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        etag,
        contentType,
        compressible,
        raw,
      };
      remember(filePath, cached);
    } else {
      cache.delete(filePath);
      cache.set(filePath, cached);
    }

    const useGzip = compressible && cached.raw.length >= GZIP_MIN_BYTES && acceptsGzip(req);
    let body = cached.raw;
    if (useGzip) {
      if (cached.gzip === undefined) {
        const compressed = gzipSync(cached.raw, { level: 4 });
        cached.gzip = compressed;
        if (cache.has(filePath)) cacheBytes += compressed.length;
      }
      body = cached.gzip;
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(body.length),
      ETag: etag,
      "Cache-Control": cacheControl,
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  }

  return {
    async serve(req, res, pathname): Promise<boolean> {
      if (req.method !== "GET" && req.method !== "HEAD") return false;

      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return false;
      }
      if (decoded.includes("\0")) return false;

      const relPath = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
      const candidate = resolve(root, relPath);
      if (!insideRoot(root, candidate)) return false;

      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          const isImmutable = decoded.startsWith("/assets/");
          const cacheControl = isImmutable ? "public, max-age=31536000, immutable" : "no-cache";
          await sendFile(req, res, candidate, info, cacheControl);
          return true;
        }
      } catch {}

      if (acceptsHtml(req) && extname(relPath) === "") {
        const indexInfo = await stat(indexPath).catch(() => undefined);
        if (indexInfo?.isFile()) {
          await sendFile(req, res, indexPath, indexInfo, "no-cache");
          return true;
        }
      }

      return false;
    },
  };
}
