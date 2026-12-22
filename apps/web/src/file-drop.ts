import { TicketId } from "@eevee/protocol";
import { type RefObject, useEffect, useEffectEvent, useState } from "react";

export const TICKET_DRAG = "application/x-eevee-ticket";

export type DropKind = "files" | "ticket";
type Dropped = { readonly files: readonly File[]; readonly ticket?: TicketId };

function dropKind({ dataTransfer }: DragEvent): DropKind | undefined {
  if (dataTransfer?.types.includes("Files")) return "files";
  return dataTransfer?.types.includes(TICKET_DRAG) ? "ticket" : undefined;
}

export function useDropZone(
  inside: RefObject<HTMLElement | null>,
  zone: string,
  accepting: boolean,
  onDrop: (dropped: Dropped) => void,
): DropKind | undefined {
  const [over, setOver] = useState<DropKind>();
  const isAccepting = useEffectEvent(() => accepting);
  const receive = useEffectEvent(onDrop);
  useEffect(() => {
    const node = inside.current?.closest<HTMLElement>(zone);
    if (!node) return;
    let depth = 0;
    const listeners = {
      dragenter(event: DragEvent) {
        const kind = dropKind(event);
        if (!kind) return;
        event.preventDefault();
        depth += 1;
        setOver(kind);
      },
      dragover(event: DragEvent) {
        if (!event.dataTransfer || !dropKind(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = isAccepting() ? "copy" : "none";
      },
      dragleave(event: DragEvent) {
        if (!dropKind(event)) return;
        depth = Math.max(0, depth - 1);
        if (!depth) setOver(undefined);
      },
      drop(event: DragEvent) {
        if (!event.dataTransfer || !dropKind(event)) return;
        event.preventDefault();
        depth = 0;
        setOver(undefined);
        if (!isAccepting()) return;
        const ticket = event.dataTransfer.getData(TICKET_DRAG);
        receive({
          files: Array.from(event.dataTransfer.files),
          ...(TicketId.is(ticket) && { ticket }),
        });
      },
    };
    const abort = new AbortController();
    const { signal } = abort;
    node.addEventListener("dragenter", listeners.dragenter, { signal });
    node.addEventListener("dragover", listeners.dragover, { signal });
    node.addEventListener("dragleave", listeners.dragleave, { signal });
    node.addEventListener("drop", listeners.drop, { signal });
    return () => abort.abort();
  }, [inside, zone]);
  return accepting ? over : undefined;
}

export function useStrayDropGuard() {
  useEffect(() => {
    function block(event: DragEvent) {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
      if (event.target instanceof Element && event.target.closest("[contenteditable='true']"))
        return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    }
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);
}
