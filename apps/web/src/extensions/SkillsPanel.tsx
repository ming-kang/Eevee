import type { SkillEntry, SkillTriggerMode } from "@eevee/protocol";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { navigate, useRoute } from "../router-store.ts";
import { settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { EmptyState, ErrorBanner, IconButton, SegmentedControl, Spinner } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { globalPolicy, matchingSkills } from "./policies.ts";

const api = client.skills();
const modes = ["model", "user", "disabled"] as const;

export function SkillsPanel({ inProject }: { inProject: boolean }) {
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
    if (busy || skill.effectiveMode === mode) return;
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
        <h2 className="st-heading">{t.skills}</h2>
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
      <p className="st-note">{inProject ? t.inProject : t.scope}</p>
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
      {data && (data.skills.length > 0 || query) && (
        <input
          className="st-field ext-search"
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
      )}
      {skills && !skills.length && <EmptyState title={query.trim() ? t.noMatches : t.noSkills} />}
      {skills?.map((skill) => (
        <div className="ext-skill" key={skill.path}>
          <details className="ext-text">
            <summary>
              <span className="st-label">{skill.name}</span>
              {skill.description && <span className="ext-description">{skill.description}</span>}
              <span className="ext-source st-note" title={skill.path}>
                <ChevronRight size={13} aria-hidden="true" />
                <span>{skill.path}</span>
              </span>
            </summary>
            <span className="st-note">
              {t.source} · {t[skill.source]}
              {skill.workspace && ` · ${skill.workspace}`}　{t.standard} · {t[skill.defaultMode]}
            </span>
          </details>
          <div aria-disabled={busy}>
            <SegmentedControl<SkillTriggerMode>
              label={skill.name}
              value={skill.effectiveMode}
              options={modes.map((value) => ({ value, label: t[value] }))}
              onChange={(mode) => change(skill, mode)}
            />
          </div>
        </div>
      ))}
    </>
  );
}
