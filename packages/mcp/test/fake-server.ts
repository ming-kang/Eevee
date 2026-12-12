import assert from "node:assert/strict";
import {
  LATEST_PROTOCOL_VERSION,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
} from "@earendil-works/pi-mcp";
import type { McpScopeContext, TransportSpec } from "../src/index.ts";

type Link = {
  readonly cwd: string;
  readonly onStdout: (bytes: Uint8Array) => void;
  readonly finish: () => void;
  buffer: string;
  closed: boolean;
};

export const TEST_CLIENT_INFO = { name: "test", version: "0.0.0" } as const;

export class FakeMcpServer {
  tools: McpTool[];
  rootsChangedCount = 0;
  closeCount = 0;
  readonly openedCwds: string[] = [];
  readonly #links = new Set<Link>();
  #heldInitializes: (() => void)[] | undefined;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  constructor(tools: McpTool[] = [{ name: "ping", inputSchema: { type: "object" } }]) {
    this.tools = tools;
  }

  get openCount(): number {
    return this.openedCwds.length;
  }

  get liveCount(): number {
    return this.#links.size;
  }

  holdInitialize(): () => void {
    const held: (() => void)[] = [];
    this.#heldInitializes = held;
    return () => {
      this.#heldInitializes = undefined;
      for (const reply of held.splice(0)) reply();
    };
  }

  createTransport(cwd: string): McpTransport {
    return new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        let finish = () => {};
        const exited = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const link: Link = { cwd, onStdout: handlers.onStdout, finish, buffer: "", closed: false };
        this.openedCwds.push(cwd);
        this.#links.add(link);
        const close = () => {
          if (link.closed) return;
          link.closed = true;
          this.closeCount += 1;
          this.#links.delete(link);
          queueMicrotask(link.finish);
        };
        return {
          write: (data) => this.#receive(link, data),
          closeStdin: close,
          close,
          exited,
        };
      },
    });
  }

  #receive(link: Link, data: string | Uint8Array): void {
    if (link.closed) return;
    link.buffer += typeof data === "string" ? data : this.#decoder.decode(data, { stream: true });
    for (;;) {
      const newline = link.buffer.indexOf("\n");
      if (newline < 0) return;
      const raw = link.buffer.slice(0, newline).trim();
      link.buffer = link.buffer.slice(newline + 1);
      if (raw) this.#handle(link, JSON.parse(raw) as Record<string, unknown>);
    }
  }

  #handle(link: Link, message: Record<string, unknown>): void {
    if (!("id" in message)) {
      if (message.method === "notifications/roots/list_changed") this.rootsChangedCount += 1;
      return;
    }
    if (!("method" in message)) return;
    const reply = (result: unknown) => this.#send(link, { jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize": {
        const initialize = () =>
          reply({
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fake", version: "1.0.0" },
          });
        if (this.#heldInitializes === undefined) initialize();
        else this.#heldInitializes.push(initialize);
        return;
      }
      case "tools/list":
        reply({ tools: this.tools });
        return;
      case "tools/call":
        reply({ content: [{ type: "text", text: `called from ${link.cwd}` }] });
        return;
      default:
        this.#send(link, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Method not found: ${String(message.method)}` },
        });
    }
  }

  #send(link: Link, message: Record<string, unknown>): void {
    if (!link.closed) link.onStdout(this.#encoder.encode(`${JSON.stringify(message)}\n`));
  }
}

export function fakeTransports(servers: Readonly<Record<string, FakeMcpServer>>) {
  return (spec: TransportSpec): McpTransport => {
    const server = servers[spec.entry.name];
    if (server === undefined) throw new Error(`No fake server for ${spec.entry.name}`);
    return server.createTransport(spec.transport === "stdio" ? spec.cwd : "");
  };
}

export function scope(name: string, overrides: Partial<McpScopeContext> = {}): McpScopeContext {
  return { scope: name, cwd: process.cwd(), env: {}, ...overrides };
}

export async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
