import type { ProjectId, QuestionId } from "@eevee/protocol";
import type { ProjectRoute, RouteState } from "../route.ts";

export function alertRoute(projectId: ProjectId, questionId?: QuestionId): ProjectRoute {
  return questionId ? { projectId, view: "board", questionId } : { projectId, view: "board" };
}

export function alertNavigation(
  projectId: ProjectId,
  questionId: QuestionId | undefined,
  compact: boolean,
  current: RouteState,
): { target: ProjectRoute; showChat: boolean } {
  const base: ProjectRoute =
    current.projectId === projectId
      ? { ...current, ...(questionId ? { questionId } : {}) }
      : alertRoute(projectId, questionId);
  if (compact) return { target: panelRoute(base, "chat"), showChat: false };
  return { target: base, showChat: true };
}

export type Side = "sidebar" | "chat";

export function panelRoute(route: ProjectRoute, panel?: Side): ProjectRoute {
  const fromChat = route.panel === "chat" || route.view === "board";
  return { ...route, panel, entry: fromChat === (panel === "chat") ? route.entry : undefined };
}
export type Preferences = {
  sidebar?: number;
  chat?: number;
  hideSidebar?: boolean;
  hideChat?: boolean;
};
export const singlePane = 925;

export function preferences(saved?: string): Preferences {
  try {
    const value = JSON.parse(saved || "{}");
    return {
      sidebar: Number.isFinite(value.sidebar) ? value.sidebar : undefined,
      chat: Number.isFinite(value.chat) ? value.chat : undefined,
      hideSidebar: value.hideSidebar === true,
      hideChat: value.hideChat === true,
    };
  } catch {
    return {};
  }
}

function bound(width: number, min: number, max: number) {
  return Math.max(min, Math.min(Math.round(width), max));
}

export function columns(width: number, prefs: Preferences) {
  const minChat = 315;
  const minSidebar = 185;
  const minCenter = 376;
  const maxSidebar = Math.min(
    Math.floor(width * 0.33),
    width - minCenter - (prefs.hideChat ? 0 : minChat),
  );
  const sidebar = prefs.hideSidebar
    ? 0
    : bound(prefs.sidebar ?? bound(width * 0.17, 206, 292), minSidebar, maxSidebar);
  const maxChat = Math.min(Math.floor(width * 0.56), width - sidebar - minCenter);
  const chat = prefs.hideChat
    ? 0
    : bound(prefs.chat ?? bound(width * 0.312, 344, 550), minChat, maxChat);
  return {
    sidebar: { size: sidebar, min: minSidebar, max: maxSidebar },
    chat: { size: chat, min: minChat, max: maxChat },
  };
}
