import type { McpStateResponse } from "@eevee/protocol";
import { client } from "../lib/client.ts";
import { followStream, SharedStore } from "../store/shared.ts";

export const mcp = client.mcp();

type State = {
  data?: McpStateResponse;
  error?: unknown;
  streamError?: unknown;
  loading: boolean;
  writing: boolean;
};

export class McpStore extends SharedStore<State> {
  #api: Pick<typeof mcp, "getState" | "streamState">;
  #active?: AbortSignal;
  #request?: AbortController;
  #stream?: AbortController;

  constructor(api: Pick<typeof mcp, "getState" | "streamState">) {
    super({ loading: true, writing: false });
    this.#api = api;
  }

  protected start(signal: AbortSignal) {
    this.#active = signal;
    this.#connect(signal);
    this.refresh();
  }

  #connect(active: AbortSignal) {
    this.#stream?.abort();
    this.#stream = new AbortController();
    const signal = AbortSignal.any([active, this.#stream.signal]);
    this.patch({ streamError: undefined });
    void followStream(
      signal,
      () => this.#api.streamState({ signal }),
      (data) => {
        this.#request?.abort();
        this.patch({ data, error: undefined, streamError: undefined, loading: false });
      },
      (streamError) => this.patch({ streamError }),
    );
  }

  refresh = () => {
    if (!this.#active || this.#active.aborted) return;
    if (this.getSnapshot().streamError != null) this.#connect(this.#active);
    this.#request?.abort();
    this.#request = new AbortController();
    const signal = AbortSignal.any([this.#active, this.#request.signal]);
    this.patch({ loading: true, error: undefined });
    void this.#api.getState(signal).then(
      (data) => {
        if (!signal.aborted) this.patch({ data, loading: false });
      },
      (error) => {
        if (!signal.aborted) this.patch({ error, loading: false });
      },
    );
  };

  async change(write: (latest: McpStateResponse) => Promise<unknown>, conflict: string) {
    const signal = this.#active;
    if (!signal || signal.aborted || this.getSnapshot().writing) throw new Error(conflict);
    this.patch({ writing: true });
    try {
      const latest = await this.#api.getState(signal);
      signal.throwIfAborted();
      await write(latest);
    } finally {
      this.patch({ writing: false });
      this.refresh();
    }
  }
}

export const mcpState = new McpStore(mcp);
