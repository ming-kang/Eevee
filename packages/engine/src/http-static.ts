import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGzip, gzip } from "node:zlib";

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
const MAX_CACHE_ENTRIES = 256;
const gzipAsync = promisify(gzip);

type Representation = "identity" | "gzip";

export type StaticAssetHandler = {
  serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
};

export function resolveDefaultWebDistDir(): string | undefined {
  for (const rel of ["./web", "../web", "../../../apps/web/dist"]) {
    const candidate = resolve(fileURLToPath(new URL(rel, import.meta.url)));
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return undefined;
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

function negotiateEncoding(
  header: string | undefined,
  compressible: boolean,
  size: number,
): Representation | undefined {
  const qualities = new Map<string, number>();
  for (const part of header?.split(",") ?? []) {
    const [coding, ...parameters] = part.trim().toLowerCase().split(";");
    if (!coding) continue;
    const q = parameters.find((parameter) => /^\s*q\s*=/.test(parameter));
    const value = q?.split("=")[1]?.trim();
    const quality =
      q === undefined
        ? 1
        : value !== undefined && /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value)
          ? Number(value)
          : 0;
    qualities.set(coding.trim(), quality);
  }
  const wildcard = qualities.get("*");
  const identity = qualities.get("identity") ?? (wildcard === 0 ? 0 : 1);
  const gz = compressible ? (qualities.get("gzip") ?? wildcard ?? 0) : 0;
  if (gz > 0 && gz >= identity && (size >= GZIP_MIN_BYTES || identity === 0)) return "gzip";
  return identity > 0 ? "identity" : undefined;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === "*") return true;
  const opaque = etag.replace(/^W\//, "");
  for (const match of header.matchAll(/(?:^|,)\s*(?:W\/)?("[!#-~\x80-\xff]*")\s*(?=,|$)/g)) {
    if (match[1] === opaque) return true;
  }
  return false;
}

function hasAssetHash(pathname: string): boolean {
  return (
    pathname.startsWith("/assets/") &&
    /-(?:[a-f0-9]{8,64}|(?=[\w-]{0,7}[A-Z0-9_])[\w-]{8})(?:\.[\w-]+)+$/.test(basename(pathname))
  );
}

async function fingerprint(
  file: FileHandle,
  size: number,
  maxCachedFileBytes: number,
): Promise<{ digest: string; size: number; raw?: Buffer }> {
  const hash = createHash("sha256");
  if (size <= maxCachedFileBytes) {
    const buffer = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) {
        const raw = buffer.subarray(0, offset);
        return { digest: hash.update(raw).digest("hex"), size: offset, raw };
      }
      offset += bytesRead;
    }
  }
  let bytes = 0;
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { digest: hash.digest("hex"), size: bytes };
}

export type StaticAssetHandlerOptions = {
  readonly maxCacheTotalBytes?: number;
  readonly maxCacheEntries?: number;
  readonly maxCachedFileBytes?: number;
};

export function createStaticAssetHandler(
  distDir: string,
  options: StaticAssetHandlerOptions = {},
): StaticAssetHandler {
  const maxCacheTotalBytes = options.maxCacheTotalBytes ?? MAX_CACHE_TOTAL_BYTES;
  const maxCacheEntries = options.maxCacheEntries ?? MAX_CACHE_ENTRIES;
  const maxCachedFileBytes = options.maxCachedFileBytes ?? MAX_CACHED_FILE_BYTES;
  const root = resolve(distDir);
  const indexPath = join(root, "index.html");
  const cache = new Map<string, Buffer>();
  const compressing = new Map<string, Promise<Buffer>>();
  let cacheBytes = 0;

  const compressedBody = (digest: string, raw: Buffer): Promise<Buffer> => {
    const existing = cache.get(digest);
    if (existing) {
      cache.delete(digest);
      cache.set(digest, existing);
      return Promise.resolve(existing);
    }
    const pending = compressing.get(digest);
    if (pending) return pending;
    const task = gzipAsync(raw, { level: 4 })
      .then((body) => {
        const bytes = body.buffer.byteLength;
        if (bytes <= maxCachedFileBytes) {
          while (cacheBytes + bytes > maxCacheTotalBytes || cache.size >= maxCacheEntries) {
            const oldest = cache.entries().next().value;
            if (!oldest) break;
            cache.delete(oldest[0]);
            cacheBytes -= oldest[1].buffer.byteLength;
          }
          cache.set(digest, body);
          cacheBytes += bytes;
        }
        return body;
      })
      .finally(() => {
        compressing.delete(digest);
      });
    compressing.set(digest, task);
    return task;
  };

  async function sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    cacheControl: string,
  ): Promise<boolean> {
    const file = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(
      () => undefined,
    );
    if (!file) return false;
    try {
      const info = await file.stat();
      if (!info.isFile()) return false;
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const compressible = COMPRESSIBLE_EXTS.has(ext);
      const { digest, size, raw } = await fingerprint(file, info.size, maxCachedFileBytes);
      const etag = `W/"${digest}"`;
      const encoding = negotiateEncoding(req.headers["accept-encoding"], compressible, size);
      if (encoding === undefined) {
        res.writeHead(406, { Vary: "Accept-Encoding", "Cache-Control": "no-store" }).end();
        return true;
      }
      const headers = {
        ETag: etag,
        "Cache-Control": cacheControl,
        Vary: "Accept-Encoding",
        "X-Content-Type-Options": "nosniff",
      };

      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.writeHead(304, headers).end();
        return true;
      }

      const body = raw && encoding === "gzip" ? await compressedBody(digest, raw) : raw;
      const length = body?.length ?? (encoding === "identity" ? size : undefined);
      res.writeHead(200, {
        ...headers,
        "Content-Type": contentType,
        ...(length === undefined ? {} : { "Content-Length": String(length) }),
        ...(encoding === "gzip" ? { "Content-Encoding": "gzip" } : {}),
      });
      if (req.method === "HEAD") res.end();
      else if (body || size === 0) res.end(body);
      else {
        const stream = file.createReadStream({ start: 0, end: size - 1, autoClose: false });
        if (encoding === "gzip") await pipeline(stream, createGzip({ level: 4 }), res);
        else await pipeline(stream, res);
      }
      return true;
    } finally {
      await file.close();
    }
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

      const cacheControl = hasAssetHash(decoded)
        ? "public, max-age=31536000, immutable"
        : "no-cache";
      if (await sendFile(req, res, candidate, cacheControl)) return true;

      if (acceptsHtml(req) && extname(relPath) === "") {
        return sendFile(req, res, indexPath, "no-cache");
      }

      return false;
    },
  };
}
