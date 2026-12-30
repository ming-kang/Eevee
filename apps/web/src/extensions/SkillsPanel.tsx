import type { SkillEntry, SkillTriggerMode } from "@eevee/protocol";
import { ChevronDown, RefreshCw, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { navigate, useRoute } from "../router-store.ts";
import { settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { EmptyState, ErrorBanner, IconButton, SegmentedControl, Spinner } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { globalPolicy, matchingSkills } from "./policies.ts";

const api = client.skills();
const modes = ["model", "user", "disabled"] as const;

function Description({ text }: { text: string }) {
  const probe = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const span = probe.current;
    const row = span?.parentElement;
    if (!span || !row) return;
    const measure = () => setOverflow(span.offsetWidth > row.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(span);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, []);
  return (
    <div className="ext-description">
      <span ref={probe} className="ext-probe" aria-hidden="true">
        {text}
      </span>
      {overflow ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>{text}</span>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      ) : (
        text
      )}
    </div>
  );
}

export function SkillsPanel() {
  const t = useLabels();
  const route = useRoute();
  const query = route.q ?? "";
  const search = (value: string) =>
    navigate({ ...route, q: value || undefined }, { replace: true });
  const { data, loading, error, refresh } = useQuery("global-skills", true, api.list);
  const action = useTask();
  const pending = useRef<AbortController>(undefined);
  useEffect(() => {
    window.addEventListener("eevee:settings-changed", refresh);
    return () => {
      pending.current?.abort();
      window.removeEventListener("eevee:settings-changed", refresh);
    };
  }, [refresh]);
  const busy = loading || action.busy;
  function change(skill: SkillEntry, mode: SkillTriggerMode) {
    if (
      busy ||
      (skill.effectiveMode === mode &&
        (mode !== skill.defaultMode || !Object.hasOwn(data?.globalPolicy ?? {}, skill.name)))
    )
      return;
    void action.run(async () => {
      const controller = new AbortController();
      pending.current = controller;
      const latest = await api.list(controller.signal);
      if (controller.signal.aborted) return;
      const policy = globalPolicy(latest, skill, mode);
      if (!policy) throw new Error(t.changed);
      await api.putPolicy({ policy });
      settingsChanged();
    });
  }
  const skills = data && matchingSkills(data.skills, query);
  return (
    <>
      <div className="ext-heading">
        <label className="ext-search">
          <Search size={15} aria-hidden="true" />
          <input
            className="st-field"
            type="search"
            aria-label={t.search}
            placeholder={t.search}
            value={query}
            onChange={(e) => search(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                search("");
              }
            }}
          />
        </label>
        <IconButton
          aria-label={t.refresh}
          disabled={busy}
          onClick={() => {
            action.clear();
            refresh();
          }}
        >
          <RefreshCw size={15} />
        </IconButton>
      </div>
      {error != null && <ErrorBanner error={error} onRetry={refresh} />}
      {action.error != null && <ErrorBanner title={t.saveFailed} error={action.error} />}
      {loading && !data && <Spinner />}
      {data?.diagnostics.map(({ path, type, message, skillName }) => (
        <div key={`${type}:${path}:${message}`} className="ext-diagnostic" data-level={type}>
          <strong>
            {t[type]}
            {skillName && ` · ${skillName}`}
          </strong>
          <span>{message}</span>
          <span>{path}</span>
        </div>
      ))}
      {skills && !skills.length && <EmptyState title={query.trim() ? t.noMatches : t.noSkills} />}
      {skills?.map((skill) => (
        <div className="ext-skill" key={skill.path}>
          <span className="st-label">{skill.name}</span>
          <div aria-disabled={busy}>
            <SegmentedControl<SkillTriggerMode>
              label={skill.name}
              value={skill.effectiveMode}
              options={modes.map((value) => ({ value, label: t[value] }))}
              onChange={(mode) => change(skill, mode)}
            />
          </div>
          {skill.description && <Description text={skill.description} />}
        </div>
      ))}
    </>
  );
}
