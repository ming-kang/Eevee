import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  request,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { createStaticAssetHandler, type StaticAssetHandlerOptions } from "../src/http-static.ts";

async function withStaticServer(
  run: (
    dir: string,
    send: (
      path: string,
      headers?: OutgoingHttpHeaders,
      method?: string,
    ) => Promise<{ headers: IncomingHttpHeaders; status: number | undefined; body: Buffer }>,
  ) => Promise<void>,
  options?: StaticAssetHandlerOptions,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-static-test-"));
  const handler = createStaticAssetHandler(dir, options);
  const server = createServer((req, res) => {
    void handler.serve(req, res, req.url ?? "/").then(
      (served) => {
        if (!served) res.writeHead(404).end();
      },
      (error) => res.destroy(error),
    );
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await run(
      dir,
      (path, headers, method) =>
        new Promise((resolve, reject) => {
          const req = request(
            { host: "127.0.0.1", port: address.port, path, headers, method },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("error", reject);
              res.on("end", () =>
                resolve({
                  headers: res.headers,
                  status: res.statusCode,
                  body: Buffer.concat(chunks),
                }),
              );
            },
          );
          req.on("error", reject);
          req.end();
        }),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(dir, { recursive: true, force: true });
  }
}

test("static validators compare weakly and detect same-size, same-mtime rewrites", async () => {
  await withStaticServer(async (dir, send) => {
    const file = join(dir, "index.html");
    await writeFile(file, "old");
    await utimes(file, 100, 100);
    const initial = await send("/");
    const tag = initial.headers.etag;
    assert.ok(tag);
    assert.equal(initial.body.toString(), "old");
    const weakMatch = await send("/", {
      "If-None-Match": `"other,tag", ${tag.replace(/^W\//, "")}`,
    });
    await writeFile(file, "new");
    await utimes(file, 100, 100);
    const rewritten = await send("/", { "If-None-Match": tag });
    assert.equal(rewritten.status, 200);
    assert.equal(rewritten.body.toString(), "new");
    assert.notEqual(rewritten.headers.etag, tag);
    assert.equal(weakMatch.status, 304);
  });
});

test("cold gzip is coalesced and retained gzip is evicted by byte and entry limits", async () => {
  const headers = { "Accept-Encoding": "gzip" };
  let operations = 0;
  const hook = createHook({
    init(_id, type) {
      if (type === "ZLIB") operations += 1;
    },
  }).enable();
  try {
    await withStaticServer(
      async (dir, send) => {
        for (let i = 0; i < 3; i += 1) {
          await writeFile(join(dir, `data-${i}.txt`), randomBytes(2048));
          const [first, second] = await Promise.all([
            send(`/data-${i}.txt`, headers),
            send(`/data-${i}.txt`, headers),
          ]);
          assert.deepEqual(first.body, second.body);
        }
        assert.equal(operations, 3);
        await send("/data-2.txt", headers);
        assert.equal(operations, 3);
        await send("/data-0.txt", headers);
        assert.equal(operations, 4);
      },
      { maxCacheTotalBytes: 3072, maxCacheEntries: 100 },
    );
    operations = 0;
    await withStaticServer(
      async (dir, send) => {
        for (let i = 0; i < 3; i += 1) {
          await writeFile(join(dir, `tiny-${i}.txt`), randomBytes(1500));
          await send(`/tiny-${i}.txt`, headers);
        }
        assert.equal(operations, 3);
        await send("/tiny-2.txt", headers);
        assert.equal(operations, 3);
        await send("/tiny-0.txt", headers);
        assert.equal(operations, 4);
      },
      { maxCacheTotalBytes: 1024 * 1024, maxCacheEntries: 2 },
    );
  } finally {
    hook.disable();
  }
});

test("static gzip negotiation handles vetoes, wildcard and HEAD for buffered and streamed bodies", async () => {
  await withStaticServer(
    async (dir, send) => {
      for (const size of [2048, 8193]) {
        const source = Buffer.alloc(size, 65);
        await writeFile(join(dir, "app.js"), source);
        const vetoed = await send("/app.js", { "Accept-Encoding": "GZip;q=0, *;q=1" });
        assert.equal(vetoed.headers["content-encoding"], undefined);
        assert.deepEqual(vetoed.body, source);
        const headers = { "Accept-Encoding": "*;q=1, identity;q=0.5" };
        const [get, head] = await Promise.all([
          send("/app.js", headers),
          send("/app.js", headers, "HEAD"),
        ]);
        assert.equal(get.headers["content-encoding"], "gzip");
        assert.deepEqual(gunzipSync(get.body), source);
        for (const name of [
          "content-type",
          "content-encoding",
          "content-length",
          "cache-control",
          "etag",
          "vary",
        ]) {
          assert.equal(head.headers[name], get.headers[name], name);
        }
        assert.equal(head.body.length, 0);
      }
    },
    { maxCachedFileBytes: 4096 },
  );
});

test("only hashed static asset names are immutable", async () => {
  await withStaticServer(async (dir, send) => {
    await mkdir(join(dir, "assets"));
    for (const name of ["custom-worker.js", "chunk-Du1C9xY_.js"]) {
      await writeFile(join(dir, "assets", name), "");
    }
    assert.equal((await send("/assets/custom-worker.js")).headers["cache-control"], "no-cache");
    assert.match(
      (await send("/assets/chunk-Du1C9xY_.js")).headers["cache-control"] ?? "",
      /immutable/,
    );
  });
});
