import type { ProjectId } from "@eevee/protocol";
import type { RefObject } from "react";
import { useTextSelection } from "../../annotations/use-selection.ts";
import { type TicketSource, ticketAnnotation } from "./ticket-view.ts";

type Props = {
  projectId: ProjectId;
  source: TicketSource;
  panel: RefObject<HTMLDivElement | null>;
};

export function TicketSelection({ projectId, source, panel }: Props) {
  useTextSelection(projectId, (element, excerpt) => {
    if (panel.current?.contains(element)) return ticketAnnotation(source, excerpt);
  });
  return null;
}
