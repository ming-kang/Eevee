import type { CodedError, LiveFrame } from "@eevee/protocol";
import type { WebSocket } from "ws";

const HEARTBEAT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 96 * 1024 * 1024;

export class LiveStream {
  readonly #socket: WebSocket;
  readonly #disposers = new AsyncDisposableStack();
  readonly #heartbeat: ReturnType<typeof setInterval>;
  #setup: Promise<void> = Promise.resolve();
  #finished: Promise<void> | undefined;
  #answered = true;
  #fragmented = false;
  shutdownFrame: LiveFrame = { event: "end", data: { reason: "closed" } };

  constructor(socket: WebSocket) {
    this.#socket = socket;
    this.#heartbeat = setInterval(() => this.#checkAlive(), HEARTBEAT_MS);
    this.#heartbeat.unref();
    socket.on("pong", () => {
      this.#answered = true;
    });
    socket.on("message", () => this.disconnect());
    socket.on("error", () => this.disconnect());
    socket.on("close", () => void this.finish());
  }

  get ended(): boolean {
    return this.#finished !== undefined;
  }

  defer(disposer: () => Promise<void> | void): void {
    this.#disposers.defer(disposer);
  }

  run(setup: () => Promise<void> | void): Promise<void> {
    const running = Promise.resolve().then(setup);
    this.#setup = running.catch(() => undefined);
    return running;
  }

  #framePayload(
    event: string,
    data: unknown,
    overflow: "reset" | "skip" | "fragment" = "reset",
  ): Buffer | undefined {
    if (this.#fragmented) {
      this.disconnect();
      return undefined;
    }
    const json = JSON.stringify({ event, data } satisfies LiveFrame);
    const bytes = Buffer.byteLength(json);
    const limit = overflow === "fragment" ? MAX_MESSAGE_BYTES : MAX_FRAME_BYTES;
    if (bytes <= limit) return Buffer.from(json);
    if (overflow !== "skip") {
      void this.finish({
        event: "reset",
        data: { reason: "too_large", bytes, limit },
      });
    }
    return undefined;
  }

  send(event: string, data: unknown, overflow?: "reset" | "skip"): boolean {
    if (this.ended) return false;
    const payload = this.#framePayload(event, data, overflow);
    if (payload === undefined) return false;
    if (this.#socket.bufferedAmount > MAX_BACKLOG_BYTES) {
      this.disconnect();
      return false;
    }
    this.#socket.send(payload, { binary: false });
    return true;
  }

  async sendAndDrain(event: string, data: unknown): Promise<void> {
    if (this.ended) return;
    const payload = this.#framePayload(event, data, "fragment");
    if (payload === undefined) return;
    try {
      for (let offset = 0; offset < payload.length && !this.ended; offset += MAX_FRAME_BYTES) {
        const part = payload.subarray(offset, offset + MAX_FRAME_BYTES);
        this.#fragmented = offset + part.length < payload.length;
        await new Promise<void>((resolve, reject) => {
          this.#socket.send(part, { binary: false, fin: !this.#fragmented }, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
    } catch {
      if (!this.ended) this.disconnect();
    }
  }

  fail(error: CodedError): void {
    void this.finish({ status: error.status, error: error.toApiError() });
  }

  finish(last?: LiveFrame): Promise<void> {
    this.#finished ??= this.#close(last);
    return this.#finished;
  }

  shutdown(): Promise<void> {
    return this.finish(this.shutdownFrame);
  }

  disconnect(): void {
    this.#socket.terminate();
    void this.finish();
  }

  async #close(last: LiveFrame | undefined): Promise<void> {
    clearInterval(this.#heartbeat);
    if (this.#fragmented) {
      this.#socket.terminate();
    } else {
      if (last !== undefined) this.#socket.send(JSON.stringify(last));
      this.#socket.close(1000);
      setTimeout(() => this.#socket.terminate(), CLOSE_TIMEOUT_MS).unref();
    }
    await this.#setup;
    await this.#disposers.disposeAsync().catch(() => undefined);
  }

  #checkAlive(): void {
    if (!this.#answered) {
      this.disconnect();
      return;
    }
    this.#answered = false;
    this.#socket.ping();
  }
}
