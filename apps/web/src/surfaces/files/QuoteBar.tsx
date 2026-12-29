import type { Annotation, ProjectId } from "@eevee/protocol";
import { useFileSelection } from "../../annotations/use-selection.ts";

export function QuoteBar({
  projectId,
  item,
  clear,
}: {
  projectId: ProjectId;
  item: Annotation;
  clear: () => void;
}) {
  useFileSelection(projectId, item, clear);
  return null;
}
