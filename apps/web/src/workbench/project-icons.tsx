import type { ProjectId } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { forget, recall, remember } from "./storage.ts";
import "./project-icons.css";

const assets = import.meta.glob<string>("./assets/{avatar,logo}/**/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
});
const icons = new Map<string, { avatar: string; logo: string }>();
const prefix = "./assets/avatar/";
for (const [path, avatar] of Object.entries(assets)) {
  if (!path.startsWith(prefix)) continue;
  const id = path.slice(prefix.length, -4);
  const logo = assets[`./assets/logo/${id}.svg`];
  if (logo) icons.set(id, { avatar, logo });
}

const changed = new EventTarget();
const keyFor = (id: ProjectId) => `eevee:project-icon:${id}`;
const known = (icon?: string) => (icon && icons.has(icon) ? icon : "eevee");

function subscribe(listener: () => void) {
  changed.addEventListener("change", listener);
  window.addEventListener("storage", listener);
  return () => {
    changed.removeEventListener("change", listener);
    window.removeEventListener("storage", listener);
  };
}

export function useProjectIcon(projectId?: ProjectId): string {
  return useSyncExternalStore(subscribe, () => known(projectId && recall(keyFor(projectId))));
}

export function forgetProjectIcon(projectId: ProjectId) {
  forget(keyFor(projectId));
  changed.dispatchEvent(new Event("change"));
}

export function setProjectIcon(projectId: ProjectId, icon: string) {
  remember(keyFor(projectId), known(icon));
  changed.dispatchEvent(new Event("change"));
}

export function ProjectAvatar({
  projectId,
  icon,
  logo,
}: {
  projectId?: ProjectId;
  icon?: string;
  logo?: boolean;
}) {
  const selected = useProjectIcon(projectId);
  const image = icons.get(known(icon ?? selected));
  return (
    <img className="wb-avatar" src={logo ? image?.logo : image?.avatar} alt="" draggable={false} />
  );
}

export function ProjectIconPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (icon: string) => void;
}) {
  const locale = useLocale();
  return (
    <fieldset className="wb-icons" aria-label={pickLabel(locale, "项目图标", "Project icon")}>
      {Array.from(icons, ([id, pair]) => (
        <button
          type="button"
          key={id}
          aria-label={id}
          title={id}
          aria-pressed={id === known(value)}
          onClick={() => onChange(id)}
        >
          <img src={pair.avatar} alt="" draggable={false} />
          <img src={pair.logo} alt="" draggable={false} />
        </button>
      ))}
    </fieldset>
  );
}
