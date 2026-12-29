import { useLayoutEffect, useRef } from "react";
import { ExtensionsPanel } from "../../extensions/ExtensionsPanel.tsx";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { ProvidersPanel } from "../../providers/ProvidersPanel.tsx";
import { formatHash } from "../../route.ts";
import { navigate, useRoute } from "../../router-store.ts";
import type { SurfaceProps } from "../contracts.ts";
import { Appearance } from "./Appearance.tsx";
import { useLabels } from "./labels.ts";
import { Maintenance } from "./Maintenance.tsx";
import { Models } from "./Models.tsx";
import { settingsPage } from "./navigation.ts";
import { ProjectSettings } from "./ProjectSettings.tsx";
import { UsagePanel } from "./UsagePanel.tsx";
import "./settings.css";

export function SettingsSurface({ active }: SurfaceProps) {
  const t = useLabels();
  const route = useRoute();
  const { projectId } = route;
  const { visible, section, tab, key, scrollKey, target } = settingsPage(route);
  const scroller = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLElement>(null);
  useScrollMemory(scrollKey, scroller, active);
  useLayoutEffect(() => {
    if (!active) return;
    const nav = tabs.current;
    const current = nav?.querySelector<HTMLElement>(`[data-section="${tab}"]`);
    if (nav && current) {
      const left = current.getBoundingClientRect().left - nav.getBoundingClientRect().left;
      if (left < 0 || left + current.offsetWidth > nav.clientWidth) nav.scrollLeft += left - 12;
    }
  }, [tab, active]);
  return (
    <div className="st-scroll" hidden={!active} ref={scroller}>
      <div className="st-sheet">
        <h1 className="st-title">{t.settings}</h1>
        <nav ref={tabs} className="st-nav" aria-label={t.sections}>
          {visible.map((name) => (
            <a
              key={name}
              data-section={name}
              aria-current={tab === name ? "page" : undefined}
              href={formatHash({ ...route, section: name, q: undefined, mode: undefined })}
            >
              {t[name]}
            </a>
          ))}
        </nav>
        <div key={key}>
          {section === "appearance" && <Appearance active={active} target={target} />}
          {section === "models" && (
            <Models
              active={active}
              manage={(q) => navigate({ ...route, section: "providers", q, mode: undefined })}
            />
          )}
          {section === "providers" && <ProvidersPanel active={active} />}
          {(section === "skills" || section === "mcp") && (
            <ExtensionsPanel active={active} section={section} projectId={projectId} />
          )}
          {section === "project" && projectId && (
            <ProjectSettings active={active} projectId={projectId} />
          )}
          {section === "usage" && <UsagePanel active={active} />}
          {section === "maintenance" && <Maintenance active={active} />}
        </div>
      </div>
    </div>
  );
}
