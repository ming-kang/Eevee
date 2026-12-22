import type { ProjectId, TicketId } from "@eevee/protocol";
import { api } from "./api.ts";
import { toActionProblem } from "./error-messages.ts";
import { showToast } from "./toast.tsx";

export async function setTicketAside(projectId: ProjectId, ticketId: TicketId, aside: boolean) {
  try {
    await api.setTicketAside(projectId, ticketId, { aside });
  } catch (error) {
    showToast("Action failed: {message}", toActionProblem(error));
    return;
  }
  if (aside)
    showToast("Set aside until its status changes", undefined, {
      action: { label: "Undo", run: () => void setTicketAside(projectId, ticketId, false) },
    });
}
