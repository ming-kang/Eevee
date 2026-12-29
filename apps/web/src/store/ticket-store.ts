import type { ProjectId, Ticket, TicketId } from "@eevee/protocol";
import { client } from "../lib/client.ts";
import { projectStore } from "./projects-store.ts";
import { type Activity, SharedStore, StoreCache, useShared } from "./shared.ts";

type TicketSnapshot = { ticket?: Ticket; loading: boolean; error?: unknown };

class TicketStore extends SharedStore<TicketSnapshot> {
  #projectId: ProjectId;
  #ticketId: TicketId;
  #request?: AbortController;
  constructor(projectId: ProjectId, ticketId: TicketId) {
    super({ loading: true });
    this.#projectId = projectId;
    this.#ticketId = ticketId;
  }
  protected start(signal: AbortSignal) {
    const project = projectStore(this.#projectId);
    const version = () => {
      const { reconnects, revisions } = project.getSnapshot();
      return `${reconnects}:${revisions?.tickets[this.#ticketId] ?? 0}`;
    };
    let current = version();
    const stop = project.subscribe(() => {
      const next = version();
      if (current === next) return;
      current = next;
      void this.refresh();
    });
    signal.addEventListener(
      "abort",
      () => {
        this.#request?.abort();
        stop();
      },
      { once: true },
    );
    void this.refresh();
  }
  refresh = async () => {
    if (!this.retained) return;
    this.#request?.abort();
    const controller = new AbortController();
    this.#request = controller;
    this.patch({ loading: true, error: undefined });
    try {
      const { ticket } = await client.getTicket(this.#projectId, this.#ticketId, controller.signal);
      if (!controller.signal.aborted) this.patch({ ticket, loading: false });
    } catch (error) {
      if (!controller.signal.aborted) this.patch({ error, loading: false });
    }
  };
}

const tickets = new StoreCache<TicketStore>(24);
export function useTicket(projectId: ProjectId, ticketId: TicketId, { active }: Activity = {}) {
  const store = tickets.get(`${projectId}/${ticketId}`, () => new TicketStore(projectId, ticketId));
  return { ...useShared(store, active), refresh: store.refresh };
}
