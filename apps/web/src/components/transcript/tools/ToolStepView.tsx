import type { TicketId } from "@eevee/protocol";
import { classifyTool, type ToolStep } from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
import { CodemodeToolView } from "./CodemodeToolView.tsx";
import { EeveeDomainToolView } from "./EeveeDomainToolView.tsx";
import { GenericToolView } from "./GenericToolView.tsx";
import { ReadToolView } from "./ReadToolView.tsx";

export function ToolStepView({
  step,
  onInspectTicket,
  onOpenTasks,
  onPreviewImage,
}: {
  readonly step: ToolStep;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
  readonly onPreviewImage?: (image: LightboxImage) => void;
}) {
  const category = classifyTool(step.name, step.arguments, step.namespace);
  const lower = step.name.toLowerCase();

  if (
    category === "read" ||
    category === "list" ||
    (category === "search" && lower !== "tool_search")
  ) {
    return <ReadToolView step={step} onPreviewImage={onPreviewImage} />;
  }
  if (category === "codemode") {
    return <CodemodeToolView step={step} onPreviewImage={onPreviewImage} />;
  }
  if (category === "ticket" || category === "tasks" || category === "memory") {
    return (
      <EeveeDomainToolView
        step={step}
        onInspectTicket={onInspectTicket}
        onOpenTasks={onOpenTasks}
      />
    );
  }
  return <GenericToolView step={step} onPreviewImage={onPreviewImage} />;
}
