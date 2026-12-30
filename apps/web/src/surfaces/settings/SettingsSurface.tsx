import { useRef } from "react";
import { ExtensionsPanel } from "../../extensions/ExtensionsPanel.tsx";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { formatHash } from "../../route.ts";
import { useRoute } from "../../router-store.ts";
import { useProjects } from "../../store/projects-store.ts";
import type { SurfaceProps } from "../contracts.ts";
import { Appearance } from "./Appearance.tsx";
import { useLabels } from "./labels.ts";
import { Maintenance } from "./Maintenance.tsx";
import { Models } from "./Models.tsx";
import { settingsPage } from "./navigation.ts";
import { ProjectSettings } from "./ProjectSettings.tsx";
import "./settings.css";

export function SettingsSurface({ active }: SurfaceProps) {
  const t = useLabels();
  const route = useRoute();
  const { projectId } = route;
  const { projects } = useProjects();
  const projectName = projects.find((project) => project.id === projectId)?.title ?? t.project;
  const { visible, section, key, anchored, target } = settingsPage(route);
  const scroller = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  useScrollMemory(key, scroller, active && !anchored, "start", sheet);
  return (
    <div className="st-scroll" hidden={!active} ref={scroller}>
      <div className="st-sheet" ref={sheet}>
        <h1 className="st-title">{t.settings}</h1>
        <nav className="st-nav" aria-label={t.sections}>
          {visible.map((name) => (
            <a
              key={name}
              data-section={name}
              title={name === "project" ? projectName : undefined}
              aria-current={section === name ? "page" : undefined}
              href={formatHash({ view: "settings", projectId, section: name })}
            >
              {name === "project" ? projectName : t[name]}
            </a>
          ))}
        </nav>
        <div key={key}>
          {section === "appearance" && <Appearance active={active} target={target} />}
          {section === "models" && <Models active={active} />}
          {(section === "skills" || section === "mcp") && (
            <ExtensionsPanel active={active} section={section} />
          )}
          {section === "project" && projectId && (
            <ProjectSettings active={active} projectId={projectId} />
          )}
          {section === "maintenance" && <Maintenance active={active} />}
        </div>
      </div>
    </div>
  );
}
