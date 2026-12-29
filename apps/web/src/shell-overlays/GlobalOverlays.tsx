import { useState } from "react";
import { useAction } from "../lib/workbench-actions.ts";
import { QuestionDialog } from "../questions/QuestionDialog.tsx";
import type { RouteState } from "../route.ts";
import { getRoute, navigate, useRoute } from "../router-store.ts";
import { useProjects } from "../store/projects-store.ts";
import { useReopenTitle } from "../workbench/use-reopen-title.ts";
import { CommandPalette, ProjectCommands } from "./CommandPalette.tsx";
import type { PaletteMode } from "./command-results.ts";
import { ShortcutHelp } from "./ShortcutHelp.tsx";
import { useNotifications } from "./use-notifications.ts";
import { useShortcuts } from "./use-shortcuts.ts";
import "./overlays.css";

function Commands({ route }: { route: RouteState }) {
  const [mode, setMode] = useState<PaletteMode>();
  const [showHelp, setHelp] = useState(false);
  const reopenTitle = useReopenTitle(route.projectId);
  const help = () => setHelp(true);
  const close = () => setMode(undefined);
  useShortcuts(route, help);
  useAction("commands", () => setMode("commands"));
  useAction("quick-open", () => setMode("quick-open"), !!route.projectId);
  return (
    <>
      {showHelp && <ShortcutHelp inProject={!!route.projectId} close={() => setHelp(false)} />}
      {mode &&
        (route.projectId ? (
          <ProjectCommands
            key={mode}
            projectId={route.projectId}
            route={route}
            mode={mode}
            close={close}
            help={help}
            reopenTitle={reopenTitle}
          />
        ) : (
          <CommandPalette key={mode} route={route} mode={mode} close={close} help={help} />
        ))}
    </>
  );
}

export function GlobalOverlays() {
  const current = useRoute();
  const { projects, summaries } = useProjects();
  useNotifications(projects, summaries);
  const route: RouteState =
    current.projectId && !projects.some(({ id }) => id === current.projectId)
      ? { view: "projects" }
      : current;
  return (
    <>
      {route.projectId && route.questionId && (
        <QuestionDialog
          questionId={route.questionId}
          open
          onClose={() => {
            if (getRoute() === route)
              navigate({ ...route, questionId: undefined }, { replace: true });
            requestAnimationFrame(() => {
              const active = document.activeElement;
              if (active && active !== document.body && active.isConnected) return;
              const target = Array.from(
                document.querySelectorAll<HTMLElement>(
                  ".wb-project, .wb-tabs .wb-tab-select[aria-current=page]",
                ),
              ).find((el) => el.getClientRects().length > 0);
              target?.focus({ preventScroll: true });
            });
          }}
        />
      )}
      <Commands key={route.projectId} route={route} />
    </>
  );
}
