import type {
  FileTreeDirectoryHandle,
  FileTreeItemHandle,
  FileTreeLabelsOption,
  FileTree as FileTreeModel,
} from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import {
  ancestorDirPaths,
  collectAllAncestorDirPaths,
  type PierreGitStatusEntry,
} from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { useTheme } from "./theme.ts";

export type PierreFileTreeHandle = {
  revealPath(path: string): void;
  collapseAll(): void;
  focusTree(): void;
};

export type PierreFileTreeProps = {
  readonly ref?: Ref<PierreFileTreeHandle>;
  readonly projectId: string;
  readonly paths: readonly string[];
  readonly gitStatus: readonly PierreGitStatusEntry[];
  readonly rootDirs: readonly string[];
  readonly activePath?: string;
  readonly searchQuery: string;
  readonly changedOnly: boolean;
  readonly onOpenPath: (path: string) => void;
  readonly onExpandedCountChange?: (hasExpanded: boolean) => void;
};

function readStoredExpanded(storageKey: string): string[] {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.endsWith("/"));
  } catch {
    return [];
  }
}

function collectExpandedDirectories(model: FileTreeModel): string[] {
  const count = model.getVisibleCount();
  if (count === 0) return [];
  const rows = model.getVisibleRows(0, count - 1);
  const expanded: string[] = [];
  for (const row of rows) {
    if (row.kind === "directory" && row.isExpanded) {
      expanded.push(row.path);
    }
  }
  return expanded;
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isDirectoryHandle(item: FileTreeItemHandle | null): item is FileTreeDirectoryHandle {
  return item !== null && "toggle" in item;
}

export default function PierreFileTree({
  ref,
  projectId,
  paths,
  gitStatus,
  rootDirs,
  activePath,
  searchQuery,
  changedOnly,
  onOpenPath,
  onExpandedCountChange,
}: PierreFileTreeProps) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const storageKey = `eevee:pierre-tree-open:${projectId}`;

  const onOpenPathRef = useRef(onOpenPath);
  onOpenPathRef.current = onOpenPath;
  const onExpandedCountChangeRef = useRef(onExpandedCountChange);
  onExpandedCountChangeRef.current = onExpandedCountChange;
  const suppressSelectionOpenRef = useRef(false);
  const lastOpenedViaSelectionRef = useRef<string | undefined>(undefined);
  const prevPathsRef = useRef<readonly string[]>(paths);
  const prevChangedOnlyRef = useRef(changedOnly);
  const prevProjectIdRef = useRef(projectId);
  const savedExpandedRef = useRef<string[] | undefined>(undefined);
  const rootDirSet = useMemo(() => new Set(rootDirs), [rootDirs]);
  const rootDirSetRef = useRef(rootDirSet);
  rootDirSetRef.current = rootDirSet;
  const changedOnlyRef = useRef(changedOnly);
  changedOnlyRef.current = changedOnly;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const labels = useMemo<FileTreeLabelsOption>(
    () => ({
      searchPlaceholder: t("Search files…"),
      containsGitStatusTitle: t("Contains modified files"),
      gitStatusTitles: {
        added: t("Added"),
        deleted: t("Deleted"),
        ignored: t("Ignored"),
        modified: t("Modified"),
        renamed: t("Renamed"),
        untracked: t("Untracked"),
      },
    }),
    [t],
  );

  const initialExpandedPaths = useMemo(() => {
    if (changedOnly) return collectAllAncestorDirPaths(paths);
    const merged = new Set<string>([...rootDirs, ...readStoredExpanded(storageKey)]);
    return [...merged];
  }, [changedOnly, paths, rootDirs, storageKey]);

  const { model } = useFileTree({
    paths,
    gitStatus,
    initialExpandedPaths,
    initialSelectedPaths: activePath ? [activePath] : undefined,
    flattenEmptyDirectories: true,
    stickyFolders: true,
    itemHeight: 30,
    icons: { set: "complete", colored: true },
    fileTreeSearchMode: "hide-non-matches",
    labels,
    onSelectionChange(selectedPaths) {
      if (suppressSelectionOpenRef.current) return;
      if (selectedPaths.length !== 1) return;
      const selected = selectedPaths[0];
      if (!selected || selected.endsWith("/")) return;
      lastOpenedViaSelectionRef.current = selected;
      queueMicrotask(() => {
        if (lastOpenedViaSelectionRef.current === selected) {
          lastOpenedViaSelectionRef.current = undefined;
        }
      });
      onOpenPathRef.current(selected);
    },
  });

  useEffect(() => {
    model.setLabels(labels);
  }, [model, labels]);

  useEffect(() => {
    model.setGitStatus(gitStatus);
  }, [model, gitStatus]);

  useEffect(() => {
    const pathsChanged = !pathsEqual(prevPathsRef.current, paths);
    const modeChanged = prevChangedOnlyRef.current !== changedOnly;
    const projectChanged = prevProjectIdRef.current !== projectId;
    if (!pathsChanged && !modeChanged && !projectChanged) return;

    let nextExpanded: string[];
    if (changedOnly) {
      if (!prevChangedOnlyRef.current && !projectChanged) {
        savedExpandedRef.current = collectExpandedDirectories(model);
      }
      nextExpanded = collectAllAncestorDirPaths(paths);
    } else if (projectChanged) {
      savedExpandedRef.current = undefined;
      nextExpanded = [...new Set([...rootDirs, ...readStoredExpanded(storageKey)])];
    } else if (modeChanged && savedExpandedRef.current) {
      nextExpanded = [...new Set([...rootDirs, ...savedExpandedRef.current])];
      savedExpandedRef.current = undefined;
    } else {
      const currentExpanded = collectExpandedDirectories(model);
      nextExpanded = [...new Set([...rootDirs, ...currentExpanded])];
    }

    prevPathsRef.current = paths;
    prevChangedOnlyRef.current = changedOnly;
    prevProjectIdRef.current = projectId;

    suppressSelectionOpenRef.current = true;
    try {
      model.resetPaths(paths, { initialExpandedPaths: nextExpanded });
      if (activePath) {
        const item = model.getItem(activePath);
        if (item && !item.isDirectory()) item.select();
      }
    } finally {
      suppressSelectionOpenRef.current = false;
    }
  }, [model, paths, changedOnly, projectId, rootDirs, storageKey, activePath]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    model.setSearch(trimmed.length > 0 ? trimmed : null);
  }, [model, searchQuery]);

  useEffect(() => {
    const currentSelected = model.getSelectedPaths();
    if (!activePath) {
      if (currentSelected.length === 0) return;
      suppressSelectionOpenRef.current = true;
      try {
        for (const selected of currentSelected) {
          model.getItem(selected)?.deselect();
        }
      } finally {
        suppressSelectionOpenRef.current = false;
      }
      return;
    }
    if (currentSelected.length === 1 && currentSelected[0] === activePath) return;
    const item = model.getItem(activePath);
    if (!item || item.isDirectory()) return;
    suppressSelectionOpenRef.current = true;
    try {
      for (const selected of currentSelected) {
        if (selected !== activePath) model.getItem(selected)?.deselect();
      }
      item.select();
    } finally {
      suppressSelectionOpenRef.current = false;
    }
  }, [model, activePath]);

  useEffect(() => {
    let persistTimer: ReturnType<typeof setTimeout> | undefined;

    const notifyAndPersist = () => {
      const expanded = collectExpandedDirectories(model);
      const hasSubfolders = expanded.some((dir) => !rootDirSetRef.current.has(dir));
      onExpandedCountChangeRef.current?.(hasSubfolders);

      if (!changedOnlyRef.current && searchQueryRef.current.trim().length === 0) {
        if (persistTimer !== undefined) clearTimeout(persistTimer);
        persistTimer = setTimeout(() => {
          persistTimer = undefined;
          try {
            sessionStorage.setItem(storageKey, JSON.stringify(expanded));
          } catch {}
        }, 250);
      }
    };

    notifyAndPersist();
    const unsubscribe = model.subscribe(notifyAndPersist);
    return () => {
      unsubscribe();
      if (persistTimer !== undefined) clearTimeout(persistTimer);
    };
  }, [model, storageKey]);

  useImperativeHandle(
    ref,
    () => ({
      revealPath(targetPath: string) {
        for (const ancestor of ancestorDirPaths(targetPath)) {
          const item = model.getItem(ancestor);
          if (isDirectoryHandle(item) && !item.isExpanded()) {
            item.expand();
          }
        }
        const target = model.getItem(targetPath);
        if (target && !target.isDirectory()) {
          suppressSelectionOpenRef.current = true;
          try {
            for (const selected of model.getSelectedPaths()) {
              if (selected !== targetPath) model.getItem(selected)?.deselect();
            }
            target.select();
          } finally {
            suppressSelectionOpenRef.current = false;
          }
        }
        model.scrollToPath(targetPath, { focus: true, offset: "center" });
      },
      collapseAll() {
        suppressSelectionOpenRef.current = true;
        try {
          model.resetPaths(prevPathsRef.current, { initialExpandedPaths: rootDirs });
        } finally {
          suppressSelectionOpenRef.current = false;
        }
      },
      focusTree() {
        const container = model.getFileTreeContainer();
        const focused = container?.shadowRoot?.querySelector<HTMLElement>(
          'button[data-item-focused="true"], button[data-type="item"]',
        );
        focused?.focus();
      },
    }),
    [model, rootDirs],
  );

  const handleHostClick = (event: MouseEvent<HTMLElement>) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    for (const node of event.nativeEvent.composedPath()) {
      if (!(node instanceof HTMLElement)) continue;
      if (node.dataset.type !== "item") continue;
      const itemPath = node.dataset.itemPath;
      if (!itemPath || itemPath.endsWith("/")) return;
      if (lastOpenedViaSelectionRef.current === itemPath) {
        lastOpenedViaSelectionRef.current = undefined;
        return;
      }
      onOpenPathRef.current(itemPath);
      return;
    }
  };

  const handleHostKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    const focused = model.getFocusedItem();
    if (!focused) return;
    event.preventDefault();
    if (isDirectoryHandle(focused)) {
      focused.toggle();
    } else {
      focused.select();
      onOpenPathRef.current(focused.getPath());
    }
  };

  const hostStyle = useMemo<CSSProperties>(
    () => ({ colorScheme: scheme, height: "100%", width: "100%" }),
    [scheme],
  );

  return (
    <FileTree
      model={model}
      className="pierre-file-tree"
      style={hostStyle}
      onClick={handleHostClick}
      onKeyDown={handleHostKeyDown}
    />
  );
}
