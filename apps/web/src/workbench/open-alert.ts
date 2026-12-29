import type { ProjectId, QuestionId } from "@eevee/protocol";
import { runAction } from "../lib/workbench-actions.ts";
import { getRoute, navigate } from "../router-store.ts";
import { alertNavigation, singlePane } from "./layout.ts";

export function openAlert(projectId: ProjectId, questionId?: QuestionId) {
  const { target, showChat } = alertNavigation(
    projectId,
    questionId,
    window.innerWidth <= singlePane,
    getRoute(),
  );
  navigate(target);
  if (showChat) {
    const destination = getRoute();
    requestAnimationFrame(() => {
      if (getRoute() === destination) runAction("show-chat");
    });
  }
}
