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
import { createStaticAssetHandler } from "../src/http-static.ts";

async function withStaticServer(
  run: (
    dir: string,
    send: (
      path: string,
      headers?: OutgoingHttpHeaders,
      method?: string,
    ) => Promise<{ headers: IncomingHttpHeaders; status: number | undefined; body: Buffer }>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-static-test-"));
  const handler = createStaticAssetHandler(dir);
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
  await withStaticServer(async (dir, send) => {
    let operations = 0;
    const hook = createHook({
      init(_id, type) {
        if (type === "ZLIB") operations += 1;
      },
    }).enable();
    const headers = { "Accept-Encoding": "gzip" };
    try {
      for (let i = 0; i < 7; i += 1) {
        await writeFile(join(dir, `large-${i}.txt`), randomBytes(4 * 1024 * 1024 - 64 * 1024));
        const path = `/large-${i}.txt`;
        const [first, second] = await Promise.all([send(path, headers), send(path, headers)]);
        assert.deepEqual(first.body, second.body);
      }
      assert.equal(operations, 7);
      await send("/large-6.txt", headers);
      assert.equal(operations, 7);
      await send("/large-0.txt", headers);
      assert.equal(operations, 8);

      const tiny = join(dir, "tiny.txt");
      for (let i = 0; i <= 256; i += 1) {
        await writeFile(tiny, String(i).padEnd(1024, " "));
        await send("/tiny.txt", headers);
      }
      assert.equal(operations, 265);
      await writeFile(tiny, "0".padEnd(1024, " "));
      await send("/tiny.txt", headers);
      assert.equal(operations, 266);
    } finally {
      hook.disable();
    }
  });
});

test("static gzip negotiation handles vetoes, wildcard and HEAD for buffered and streamed bodies", async () => {
  await withStaticServer(async (dir, send) => {
    for (const size of [2048, 4 * 1024 * 1024 + 1]) {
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
  });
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
