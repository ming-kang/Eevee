import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("./diagram-frame.html", import.meta.url), "utf8");
const nonce = "0123456789abcdef0123456789abcdef";

const libraryStub = `globalThis.mermaid = {
  initialize() {},
  async render(_id, source) {
    if (source.includes("INVALID")) throw new Error("parse error");
    return { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"></svg>' };
  },
};`;

function makeSandbox() {
  const messages = new Map<string, (...args: never[]) => void>();
  const replies: unknown[] = [];
  const waiters: ((value: unknown) => void)[] = [];
  const executedScripts: string[] = [];
  const externalScripts: string[] = [];
  const svgElement = {
    localName: "svg",
    querySelectorAll: () => [],
    getAttribute: () => "0 0 120 60",
    setAttribute() {},
    style: { removeProperty() {} },
  };

  const document = {
    createElement(tag: string) {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toBlob: (done: (blob: Blob | null) => void) =>
            done(new Blob(["png-bytes"], { type: "image/png" })),
        };
      }
      return {
        nonce: "",
        textContent: "",
        src: "",
        remove() {},
      };
    },
    head: {
      append(node: { nonce?: string; textContent?: string; src?: string }) {
        if (node.src) externalScripts.push(node.src);
        if (node.nonce !== nonce) return;
        if (node.textContent) {
          executedScripts.push(node.textContent);
          vm.runInContext(node.textContent, context);
        }
      },
    },
  };

  const sandbox: Record<string, unknown> = {
    document,
    DOMParser: class {
      parseFromString() {
        return { documentElement: svgElement };
      }
    },
    XMLSerializer: class {
      serializeToString() {
        return "<svg/>";
      }
    },
    Image: class {
      src = "";
      decode() {
        return Promise.resolve();
      }
    },
    Blob,
    addEventListener(type: string, handler: never) {
      messages.set(type, handler as (...args: never[]) => void);
    },
  };
  sandbox.parent = sandbox;
  const context = vm.createContext(sandbox);

  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const tagNonce = /nonce="([^"]+)"/.exec(attrs)?.[1]?.replaceAll("__NONCE__", nonce) ?? "";
    const src = /src="([^"]+)"/.exec(attrs)?.[1];
    if (src) {
      externalScripts.push(src);
      continue;
    }
    if (tagNonce !== nonce) continue;
    executedScripts.push(body);
    vm.runInContext(body.replaceAll("__NONCE__", nonce), context);
  }

  const port = {
    close() {},
    postMessage: (data: unknown) => {
      const waiter = waiters.shift();
      if (waiter) waiter(data);
      else replies.push(data);
    },
  };

  return {
    externalScripts,
    executedScripts,
    send(data: unknown) {
      const handler = messages.get("message");
      assert.ok(handler, "sandbox message listener registered");
      handler({ source: vm.runInContext("parent", context), data, ports: [port] } as never);
    },
    nextReply: () => {
      if (replies.length > 0) return Promise.resolve(replies.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for sandbox reply")),
          500,
        );
        waiters.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
  };
}

test("sandbox draws a PNG from library delivered by the parent without external script requests", async () => {
  const box = makeSandbox();
  box.send({ source: "graph LR\nA --> B", dark: false, library: libraryStub });
  const image = (await box.nextReply()) as Blob | null;
  assert.ok(image instanceof Blob, `expected PNG Blob, got ${String(image)}`);
  assert.equal(image.type, "image/png");
  assert.deepEqual(box.externalScripts, []);
});

test("sandbox reuses loaded library for later diagrams and falls back cleanly on invalid or missing library", async () => {
  const box = makeSandbox();
  box.send({ source: "graph LR\nA --> B", dark: false, library: libraryStub });
  assert.equal(box.executedScripts.length, 2);
  assert.ok((await box.nextReply()) instanceof Blob);

  box.send({ source: "graph LR\nINVALID {{", dark: false });
  assert.equal(await box.nextReply(), null);

  box.send({ source: "graph LR\nA --> C", dark: true });
  assert.ok((await box.nextReply()) instanceof Blob);
  assert.equal(box.executedScripts.length, 2);

  const empty = makeSandbox();
  empty.send({ source: "graph LR\nA --> B", dark: false });
  assert.equal(await empty.nextReply(), null);
});
