import type { TicketId } from "@eevee/protocol";
import type { ComponentType } from "react";
import { resolveToolPresenter, type ToolStep, type ToolViewKind } from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
import { CodemodeToolView } from "./CodemodeToolView.tsx";
import { MemoryToolView, TasksToolView, TicketStepToolView } from "./EeveeDomainToolView.tsx";
import { GenericToolView } from "./GenericToolView.tsx";
import { GrepToolView, ListToolView, ReadFileToolView } from "./ReadToolView.tsx";

export type ToolStepViewProps = {
  readonly step: ToolStep;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
  readonly onPreviewImage?: (image: LightboxImage) => void;
};

const VIEW_BY_KIND: Readonly<Record<ToolViewKind, ComponentType<ToolStepViewProps>>> = {
  read: ReadFileToolView,
  grep: GrepToolView,
  list: ListToolView,
  codemode: CodemodeToolView,
  ticket: TicketStepToolView,
  tasks: TasksToolView,
  memory: MemoryToolView,
  generic: GenericToolView,
};

export function ToolStepView(props: ToolStepViewProps) {
  const { view } = resolveToolPresenter(props.step.name, props.step.namespace);
  const View = VIEW_BY_KIND[view];
  return <View {...props} />;
}
