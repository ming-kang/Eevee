import type { ProjectActivitySummary, ProjectId, ProjectSummary } from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { isTerminalStreamEnd, runBackoffStream } from "./backoff.ts";
import { applyProjectSummariesEvent } from "./workbench-state.ts";

export type ProjectSummariesStore = {
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
  readonly upsertProject: (project: ProjectSummary) => void;
  readonly removeProject: (id: ProjectId) => void;
};

export function useProjectSummaries(enabled: boolean): ProjectSummariesStore {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [summaries, setSummaries] = useState<Record<string, ProjectActivitySummary>>({});
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const knownIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    knownIdsRef.current = new Set(projects.map((p) => p.id));
  }, [projects]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
      setLoaded(true);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setProjects([]);
      setSummaries({});
      setLoaded(false);
      setError(undefined);
      return;
    }

    let active = true;
    const controller = new AbortController();

    setLoading(true);
    void api
      .listProjects(controller.signal)
      .then((res) => {
        if (!active || controller.signal.aborted) return;
        setProjects(res.projects);
        setLoaded(true);
        setError(undefined);
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });

    void runBackoffStream(
      {
        signal: controller.signal,
        initialDelayMs: 700,
        maxDelayMs: 10_000,
      },
      async ({ signal, resetBackoff, stop }) => {
        for await (const event of api.streamProjectSummaries({ signal })) {
          if (signal.aborted) return;
          if (event.type === "end") {
            if (isTerminalStreamEnd(event.reason)) stop();
            return;
          }
          resetBackoff();
          setSummaries((prev) => applyProjectSummariesEvent(prev, event));
          if (event.type === "summary" && !knownIdsRef.current.has(event.projectId)) {
            void api
              .listProjects(signal)
              .then((res) => {
                if (!signal.aborted) setProjects(res.projects);
              })
              .catch(() => {});
          } else if (event.type === "removed" && knownIdsRef.current.has(event.projectId)) {
            setProjects((prev) => prev.filter((item) => item.id !== event.projectId));
          }
        }
      },
    );

    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled]);

  const upsertProject = useCallback((project: ProjectSummary) => {
    setProjects((prev) => {
      const idx = prev.findIndex((item) => item.id === project.id);
      if (idx === -1) return [project, ...prev];
      return prev.map((item, i) => (i === idx ? project : item));
    });
  }, []);

  const removeProject = useCallback((id: ProjectId) => {
    setProjects((prev) => prev.filter((item) => item.id !== id));
    setSummaries((prev) => {
      if (!Object.hasOwn(prev, id)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  return {
    projects,
    summaries,
    loading,
    loaded,
    error,
    refresh,
    upsertProject,
    removeProject,
  };
}
