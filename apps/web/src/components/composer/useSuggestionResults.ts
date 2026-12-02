import type {
  ComposerSuggestionMatch,
  ComposerSuggestionResults,
} from "@earendil-works/elanor-react";
import type { SkillEntry, TicketView, WorkspaceFile } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import {
  filterWorkspaceFiles,
  mentionItems,
  type SuggestionItem,
  type SuggestionTarget,
  searchesFiles,
  skillItems,
  slashCommandItems,
  suggestionTarget,
} from "../../lib/composer-suggestions.ts";

const SKILLS_CACHE_TTL_MS = 4000;
const PROJECT_FILES_CACHE_TTL_MS = 15_000;
const INITIAL_FILES_FETCH_LIMIT = 100;
const DISPLAY_FILES_LIMIT = 24;
const REMOTE_SEARCH_DEBOUNCE_MS = 50;

type CachedSkills = {
  readonly skills: readonly SkillEntry[];
  readonly fetchedAt: number;
};

type CachedProjectFiles = {
  readonly files: readonly WorkspaceFile[];
  readonly complete: boolean;
  readonly fetchedAt: number;
};

type RemoteFileQueryResult = {
  readonly projectId: string;
  readonly query: string;
  readonly files: readonly WorkspaceFile[];
};

const skillsCache = new Map<string, CachedSkills>();
const projectFilesCache = new Map<string, CachedProjectFiles>();

function useSkillCatalog(projectId: string | undefined, query: string | undefined) {
  const cacheKey = projectId ?? "__global__";
  const inflightKeyRef = useRef<string | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const [skills, setSkills] = useState<readonly SkillEntry[] | undefined>(
    () => skillsCache.get(cacheKey)?.skills,
  );
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    abortRef.current?.abort();
    inflightKeyRef.current = undefined;
    setError(undefined);
    setSkills(skillsCache.get(cacheKey)?.skills);
  }, [cacheKey]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (query === undefined) return;
    const cached = skillsCache.get(cacheKey);
    if (cached !== undefined && Date.now() - cached.fetchedAt < SKILLS_CACHE_TTL_MS) {
      setSkills(cached.skills);
      return;
    }
    if (inflightKeyRef.current === cacheKey) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inflightKeyRef.current = cacheKey;
    setError(undefined);

    const request = projectId
      ? api.skills(projectId).list(controller.signal)
      : api.listSkills(controller.signal);

    void request
      .then((res) => {
        if (controller.signal.aborted) return;
        skillsCache.set(cacheKey, { skills: res.skills, fetchedAt: Date.now() });
        setSkills(res.skills);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted && inflightKeyRef.current === cacheKey) {
          inflightKeyRef.current = undefined;
        }
      });
  }, [query, cacheKey, projectId]);

  return { skills, error };
}

function useFileSearch(
  projectId: string | undefined,
  match: ComposerSuggestionMatch | null,
  target: SuggestionTarget | undefined,
) {
  const searching = target !== undefined && searchesFiles(target) && projectId !== undefined;
  const query = searching ? target.query : undefined;

  const [cached, setCached] = useState<CachedProjectFiles | undefined>(() =>
    projectId ? projectFilesCache.get(projectId) : undefined,
  );
  const [baseFailed, setBaseFailed] = useState(false);
  const [remote, setRemote] = useState<RemoteFileQueryResult | undefined>(undefined);

  const baseAbortRef = useRef<AbortController | undefined>(undefined);
  const baseInflightProjectRef = useRef<string | undefined>(undefined);
  const remoteAbortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    baseAbortRef.current?.abort();
    baseInflightProjectRef.current = undefined;
    remoteAbortRef.current?.abort();
    setBaseFailed(false);
    setRemote(undefined);
    setCached(projectId ? projectFilesCache.get(projectId) : undefined);
  }, [projectId]);

  useEffect(
    () => () => {
      baseAbortRef.current?.abort();
      remoteAbortRef.current?.abort();
    },
    [],
  );

  // Immediately warm/refresh the project's top-100 file index when @ opens (0ms debounce).
  useEffect(() => {
    if (!searching || projectId === undefined) return;
    const entry = projectFilesCache.get(projectId);
    const fresh = entry !== undefined && Date.now() - entry.fetchedAt < PROJECT_FILES_CACHE_TTL_MS;
    if (fresh) {
      setCached(entry);
      return;
    }
    if (baseInflightProjectRef.current === projectId) return;

    baseAbortRef.current?.abort();
    const controller = new AbortController();
    baseAbortRef.current = controller;
    baseInflightProjectRef.current = projectId;
    setBaseFailed(false);

    void api
      .listProjectFiles(projectId, {
        q: "",
        limit: INITIAL_FILES_FETCH_LIMIT,
        signal: controller.signal,
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        const next: CachedProjectFiles = {
          files: res.files,
          complete: res.files.length < INITIAL_FILES_FETCH_LIMIT,
          fetchedAt: Date.now(),
        };
        projectFilesCache.set(projectId, next);
        setCached(next);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setBaseFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted && baseInflightProjectRef.current === projectId) {
          baseInflightProjectRef.current = undefined;
        }
      });
  }, [searching, projectId]);

  // Only hit the backend per-query when the repo has more files than the initial index cap.
  const needsRemoteQuery =
    searching &&
    projectId !== undefined &&
    query !== undefined &&
    query.trim().length > 0 &&
    cached !== undefined &&
    !cached.complete;

  useEffect(() => {
    if (!needsRemoteQuery || projectId === undefined || query === undefined) return;
    if (remote?.projectId === projectId && remote.query === query) return;

    remoteAbortRef.current?.abort();
    const controller = new AbortController();
    remoteAbortRef.current = controller;
    const timer = window.setTimeout(() => {
      void api
        .listProjectFiles(projectId, {
          q: query,
          limit: DISPLAY_FILES_LIMIT,
          signal: controller.signal,
        })
        .then((res) => {
          if (!controller.signal.aborted) {
            setRemote({ projectId, query, files: res.files });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemote({ projectId, query, files: [] });
          }
        });
    }, REMOTE_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [needsRemoteQuery, projectId, query, remote]);

  const cancel = useCallback(() => {
    remoteAbortRef.current?.abort();
  }, []);

  const resolved = useMemo(() => {
    if (!searching || match === null || query === undefined || projectId === undefined) {
      return { files: undefined, answeredMatch: undefined, loading: false };
    }
    if (remote && remote.projectId === projectId && remote.query === query) {
      return { files: remote.files, answeredMatch: match, loading: false };
    }
    if (cached !== undefined) {
      const localFiles = filterWorkspaceFiles(cached.files, query, DISPLAY_FILES_LIMIT);
      if (cached.complete || query.trim() === "") {
        return { files: localFiles, answeredMatch: match, loading: false };
      }
      if (localFiles.length > 0) {
        return { files: localFiles, answeredMatch: match, loading: false };
      }
      return { files: undefined, answeredMatch: undefined, loading: true };
    }
    if (baseFailed) {
      return { files: [] as readonly WorkspaceFile[], answeredMatch: match, loading: false };
    }
    return { files: undefined, answeredMatch: undefined, loading: true };
  }, [searching, match, query, projectId, remote, cached, baseFailed]);

  return {
    searching,
    files: resolved.files,
    answeredMatch: resolved.answeredMatch,
    loading: resolved.loading,
    cancel,
  };
}

export type SuggestionState = {
  readonly target: SuggestionTarget | undefined;
  readonly results: ComposerSuggestionResults<SuggestionItem> | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly cancel: () => void;
};

export function useSuggestionResults(
  projectId: string | undefined,
  tickets: readonly TicketView[] | undefined,
  match: ComposerSuggestionMatch | null,
): SuggestionState {
  const target = useMemo(() => (match ? suggestionTarget(match) : undefined), [match]);
  const catalog = useSkillCatalog(projectId, target?.kind === "skill" ? target.query : undefined);
  const fileSearch = useFileSearch(projectId, match, target);

  return useMemo(() => {
    if (!match || !target) {
      return {
        target,
        results: undefined,
        loading: false,
        error: undefined,
        cancel: fileSearch.cancel,
      };
    }

    if (target.kind === "skill") {
      const commands = target.explicit ? [] : slashCommandItems(target.query);
      const skills = catalog.skills ? skillItems(catalog.skills, target.query) : [];
      return {
        target,
        results: { match, items: [...commands, ...skills] },
        loading:
          catalog.skills === undefined && catalog.error === undefined && commands.length === 0,
        error: catalog.skills === undefined ? catalog.error : undefined,
        cancel: fileSearch.cancel,
      };
    }

    if (!fileSearch.searching) {
      return {
        target,
        results: { match, items: mentionItems([], tickets, target.query, target.scope) },
        loading: false,
        error: undefined,
        cancel: fileSearch.cancel,
      };
    }

    const answeredMatch = fileSearch.answeredMatch;
    return {
      target,
      results:
        answeredMatch && fileSearch.files !== undefined
          ? {
              match: answeredMatch,
              items: mentionItems(fileSearch.files, tickets, target.query, target.scope),
            }
          : undefined,
      loading: fileSearch.loading,
      error: undefined,
      cancel: fileSearch.cancel,
    };
  }, [match, target, catalog.skills, catalog.error, fileSearch, tickets]);
}
