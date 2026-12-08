import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { utf8HeadClip } from "@eevee/agent";

export const DEFAULT_MCP_LOG_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MCP_RING_LINES = 100;
export const DEFAULT_MCP_RING_BYTES = 32 * 1024;

export type McpServerLogOptions = {
  readonly logPath?: string;
  readonly maxFileBytes?: number;
  readonly maxLinesPerServer?: number;
  readonly maxBytesPerServer?: number;
};

type ServerRing = {
  readonly lines: string[];
  readonly lineBytes: number[];
  bytes: number;
  partialStderr: string;
};

function formatNotificationMessage(params: unknown): {
  readonly level: string;
  readonly message: string;
} {
  if (typeof params !== "object" || params === null) {
    return { level: "info", message: String(params ?? "") };
  }
  const record = params as Record<string, unknown>;
  const level = typeof record.level === "string" && record.level !== "" ? record.level : "info";
  const logger =
    typeof record.logger === "string" && record.logger !== "" ? `${record.logger}: ` : "";
  let body: string;
  if (typeof record.data === "string") {
    body = record.data;
  } else if (record.data === undefined) {
    body = "";
  } else {
    try {
      body = JSON.stringify(record.data);
    } catch {
      body = String(record.data);
    }
  }
  return { level, message: `${logger}${body}` };
}

export class McpServerLog {
  private readonly logPath?: string;
  private readonly maxFileBytes: number;
  private readonly maxLinesPerServer: number;
  private readonly maxBytesPerServer: number;
  private readonly rings = new Map<string, ServerRing>();
  private readonly pendingWrites: string[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private drainScheduled = false;
  private currentBytes?: number;
  private dirPrepared = false;
  private closed = false;

  constructor(options: McpServerLogOptions = {}) {
    this.logPath = options.logPath;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MCP_LOG_MAX_FILE_BYTES;
    this.maxLinesPerServer = options.maxLinesPerServer ?? DEFAULT_MCP_RING_LINES;
    this.maxBytesPerServer = options.maxBytesPerServer ?? DEFAULT_MCP_RING_BYTES;
  }

  recordStderr(server: string, chunk: string): void {
    if (chunk === "") return;
    const ring = this.ensureRing(server);
    ring.partialStderr += chunk;
    const parts = ring.partialStderr.split(/\r?\n/);
    ring.partialStderr = parts.pop() ?? "";
    for (const part of parts) {
      if (part === "") continue;
      this.appendEntry(server, "stderr", part);
    }
  }

  flushStderr(server: string): void {
    const ring = this.rings.get(server);
    if (ring === undefined || ring.partialStderr === "") return;
    const trailing = ring.partialStderr.replace(/\r$/, "");
    ring.partialStderr = "";
    if (trailing !== "") {
      this.appendEntry(server, "stderr", trailing);
    }
  }

  recordNotification(server: string, params: unknown): void {
    const { level, message } = formatNotificationMessage(params);
    if (message === "") return;
    for (const line of message.split(/\r?\n/)) {
      if (line === "") continue;
      this.appendEntry(server, `mcp:${level}`, line);
    }
  }

  recordDiagnostic(server: string, level: string, message: string): void {
    if (message === "") return;
    for (const line of message.split(/\r?\n/)) {
      if (line === "") continue;
      this.appendEntry(server, level, line);
    }
  }

  getServerLogs(server: string): readonly string[] {
    const ring = this.rings.get(server);
    if (ring === undefined) return [];
    return [...ring.lines];
  }

  clearServerLogs(server: string): void {
    this.rings.delete(server);
  }

  flush(): Promise<void> {
    return this.writeChain;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const server of this.rings.keys()) {
      this.flushStderr(server);
    }
    await this.writeChain;
  }

  private ensureRing(server: string): ServerRing {
    let ring = this.rings.get(server);
    if (ring === undefined) {
      ring = { lines: [], lineBytes: [], bytes: 0, partialStderr: "" };
      this.rings.set(server, ring);
    }
    return ring;
  }

  private appendEntry(server: string, tag: string, message: string): void {
    const timestamp = new Date().toISOString();
    const ringLine = utf8HeadClip(`${timestamp} [${tag}] ${message}`, this.maxBytesPerServer);
    const ring = this.ensureRing(server);
    const lineBytes = Buffer.byteLength(ringLine, "utf8");
    ring.lines.push(ringLine);
    ring.lineBytes.push(lineBytes);
    ring.bytes += lineBytes;
    while (
      ring.lines.length > this.maxLinesPerServer ||
      (ring.lines.length > 1 && ring.bytes > this.maxBytesPerServer)
    ) {
      ring.lines.shift();
      const removedBytes = ring.lineBytes.shift();
      if (removedBytes !== undefined) {
        ring.bytes -= removedBytes;
      }
    }

    if (this.logPath !== undefined && !this.closed) {
      const fileLine = `${timestamp} [${server}] [${tag}] ${message}\n`;
      this.enqueueWrite(fileLine);
    }
  }

  private enqueueWrite(line: string): void {
    const logPath = this.logPath;
    if (logPath === undefined) return;
    this.pendingWrites.push(line);
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    this.writeChain = this.writeChain.then(() => this.drainPending(logPath)).catch(() => undefined);
  }

  private async drainPending(logPath: string): Promise<void> {
    this.drainScheduled = false;
    while (this.pendingWrites.length > 0) {
      const batch = this.pendingWrites.splice(0);
      if (!this.dirPrepared) {
        await mkdir(dirname(logPath), { recursive: true });
        this.dirPrepared = true;
      }
      if (this.currentBytes === undefined) {
        try {
          this.currentBytes = (await stat(logPath)).size;
        } catch {
          this.currentBytes = 0;
        }
      }
      let chunk = "";
      let chunkBytes = 0;
      const flushChunk = async () => {
        if (chunkBytes === 0) return;
        await appendFile(logPath, chunk, "utf8");
        this.currentBytes = (this.currentBytes ?? 0) + chunkBytes;
        chunk = "";
        chunkBytes = 0;
      };
      for (const line of batch) {
        const lineBytes = Buffer.byteLength(line, "utf8");
        const projected = (this.currentBytes ?? 0) + chunkBytes;
        if (projected > 0 && projected + lineBytes > this.maxFileBytes) {
          await flushChunk();
          const rotated = `${logPath}.1`;
          await rm(rotated, { force: true }).catch(() => undefined);
          await rename(logPath, rotated).catch(() => undefined);
          this.currentBytes = 0;
        }
        chunk += line;
        chunkBytes += lineBytes;
      }
      await flushChunk();
    }
  }
}
