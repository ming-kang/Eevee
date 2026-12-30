import type { ProjectDirectoryResponse } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";

export type DirectoryPage = ProjectDirectoryResponse & { state?: "loading" | "retry" | "refresh" };
export type DirectoryPages = ReadonlyMap<string, DirectoryPage>;
type FetchPage = (
  cursor: string | undefined,
  signal: AbortSignal,
) => Promise<ProjectDirectoryResponse>;

export class DirectoryRequests {
  #pages = new Map<string, DirectoryPage>();
  #pending = new Map<string, { request: AbortController; saved?: DirectoryPage }>();
  #publish: (pages: DirectoryPages) => void;

  constructor(publish: (pages: DirectoryPages) => void) {
    this.#publish = publish;
  }

  #update(id: string, page: DirectoryPage) {
    this.#pages.set(id, page);
    this.#publish(new Map(this.#pages));
  }

  clear(parent?: string) {
    const size = this.#pages.size;
    for (const id of this.#pages.keys()) {
      if (parent && id !== parent && !id.startsWith(`${parent}/`)) continue;
      this.#pending.get(id)?.request.abort();
      this.#pending.delete(id);
      this.#pages.delete(id);
    }
    if (this.#pages.size !== size) this.#publish(new Map(this.#pages));
  }

  cancelPending() {
    for (const [id, { request, saved }] of this.#pending) {
      request.abort();
      if (saved) this.#pages.set(id, saved);
      else this.#pages.delete(id);
    }
    if (this.#pending.size) this.#publish(new Map(this.#pages));
    this.#pending.clear();
  }

  async load(id: string, fetch: FetchPage) {
    if (this.#pending.has(id)) return;
    const request = new AbortController();
    const saved = this.#pages.get(id);
    this.#pending.set(id, { request, saved });
    const previous = saved ?? { paths: [], truncated: false };
    this.#update(id, { ...previous, state: "loading" });
    try {
      const page = await fetch(previous.nextCursor, request.signal);
      if (!request.signal.aborted)
        this.#update(id, { ...page, paths: previous.paths.concat(page.paths) });
    } catch (error) {
      if (request.signal.aborted) return;
      if (isApiError(error, "revision_conflict")) {
        this.clear(id);
        this.#update(id, { paths: [], truncated: false, state: "refresh" });
      } else this.#update(id, { ...previous, state: "retry" });
    } finally {
      if (!request.signal.aborted) this.#pending.delete(id);
    }
  }
}
