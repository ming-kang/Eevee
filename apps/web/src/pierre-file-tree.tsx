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
  useState,
} from "react";
import {
  ancestorDirPaths,
  collectAllAncestorDirPaths,
  type PierreGitStatusEntry,
  treeExpansionStorageKey,
} from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { enableScrollbars } from "./scrollbars.ts";
import { useTheme } from "./theme.ts";

export { clearProjectTreeExpansion } from "./file-tree.ts";

export type PierreFileTreeHandle = {
  collapseAll(): void;
  focusTree(): void;
};

type PierreFileTreeProps = {
  readonly ref?: Ref<PierreFileTreeHandle>;
  readonly expansionKey: string;
  readonly paths: readonly string[];
  readonly gitStatus: readonly PierreGitStatusEntry[];
  readonly rootDirs: readonly string[];
  readonly activePath?: string;
  readonly reveal?: object;
  readonly revealPath?: string;
  readonly searchQuery: string;
  readonly changedOnly: boolean;
  readonly onOpenPath: (path: string) => void;
  readonly onPathMenu: (event: MouseEvent, path: string) => void;
  readonly onExpandedCountChange?: (hasExpanded: boolean) => void;
};

function readStoredExpanded(storageKey: string): string[] | undefined {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    return parsed.filter((item): item is string => typeof item === "string" && item.endsWith("/"));
  } catch {}
}

function visibleRows(model: FileTreeModel) {
  const count = model.getVisibleCount();
  return count === 0 ? [] : model.getVisibleRows(0, count - 1);
}

function visibleDirectories(model: FileTreeModel) {
  return visibleRows(model).filter((row) => row.kind === "directory");
}

function rowShowing(model: FileTreeModel, path: string) {
  const rows = visibleRows(model);
  return rows.find((row) => row.path === path) ?? rows.find((row) => row.path.startsWith(path));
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

function collapseImplicitAncestors(model: FileTreeModel, expanded: ReadonlySet<string>) {
  const collapsed = new Set<string>();
  for (const path of expanded) {
    for (const ancestor of ancestorDirPaths(path)) {
      if (!expanded.has(ancestor)) collapsed.add(ancestor);
    }
  }
  for (const path of collapsed) {
    const item = model.getItem(path);
    if (isDirectoryHandle(item)) item.collapse();
  }
}

function pathUnder(event: MouseEvent<HTMLElement>) {
  for (const node of event.nativeEvent.composedPath())
    if (node instanceof HTMLElement && node.dataset.type === "item") return node.dataset.itemPath;
}

const ROW_DRAW_FRAMES = 30;

function treeElement(model: FileTreeModel) {
  return model.getFileTreeContainer()?.shadowRoot?.querySelector<HTMLElement>('[role="tree"]');
}

function focusTreeRow(model: FileTreeModel, path: string | null) {
  const row =
    path &&
    treeElement(model)?.querySelector<HTMLElement>(
      `[role="treeitem"][data-item-path="${CSS.escape(path)}"]`,
    );
  if (row) row.focus({ preventScroll: true });
  return !!row;
}

export default function PierreFileTree({
  ref,
  expansionKey,
  paths,
  gitStatus,
  rootDirs,
  activePath,
  reveal,
  revealPath,
  searchQuery,
  changedOnly,
  onOpenPath,
  onPathMenu,
  onExpandedCountChange,
}: PierreFileTreeProps) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const storageKey = treeExpansionStorageKey(expansionKey);

  const onOpenPathRef = useRef(onOpenPath);
  onOpenPathRef.current = onOpenPath;
  const onExpandedCountChangeRef = useRef(onExpandedCountChange);
  onExpandedCountChangeRef.current = onExpandedCountChange;
  const prevPathsRef = useRef<readonly string[]>(paths);
  const prevChangedOnlyRef = useRef(changedOnly);
  const [savedExpanded] = useState(() => new Set(readStoredExpanded(storageKey) ?? rootDirs));
  const restoringExpansion = useRef(false);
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
      containsGitStatusTitle: t("Contains changed files"),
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
    return [...savedExpanded];
  }, [changedOnly, paths, savedExpanded]);

  const { model } = useFileTree({
    paths,
    gitStatus,
    initialExpandedPaths,
    initialSelectedPaths: activePath ? [activePath] : undefined,
    flattenEmptyDirectories: true,
    stickyFolders: true,
    itemHeight: window.matchMedia("(pointer: coarse)").matches ? 40 : 28,
    unsafeCSS: `
      [data-file-tree-virtualized-scroll][data-scrolling] { --trees-scrollbar-thumb-current: var(--ev-scrollbar); }
      [data-file-tree-virtualized-scroll]::-webkit-scrollbar-thumb:hover,
      [data-file-tree-virtualized-scroll]::-webkit-scrollbar-thumb:active { background-color: var(--ev-scrollbar-hover); }
      @media (forced-colors: active) {
        [role="treeitem"][aria-selected="true"] { outline: 2px solid Highlight; outline-offset: -2px; }
      }`,
    icons: { set: "complete", colored: true },
    fileTreeSearchMode: "hide-non-matches",
    labels,
  });

  const treeLabel = t("Workspace files");
  useEffect(() => {
    let observer: MutationObserver | undefined;
    let disableScrollbars: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      const shadow = model.getFileTreeContainer()?.shadowRoot;
      if (!shadow) return;
      disableScrollbars = enableScrollbars(shadow);
      const labelTree = () =>
        shadow.querySelector('[role="tree"]')?.setAttribute("aria-label", treeLabel);
      labelTree();
      observer = new MutationObserver(labelTree);
      observer.observe(shadow, { childList: true, subtree: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      disableScrollbars?.();
    };
  }, [model, treeLabel]);

  useEffect(() => {
    model.setLabels(labels);
  }, [model, labels]);

  useEffect(() => {
    model.setGitStatus(gitStatus);
  }, [model, gitStatus]);

  useEffect(() => {
    if (!prevChangedOnlyRef.current) collapseImplicitAncestors(model, savedExpanded);
  }, [model, savedExpanded]);

  useEffect(() => {
    const pathsChanged = !pathsEqual(prevPathsRef.current, paths);
    const modeChanged = prevChangedOnlyRef.current !== changedOnly;
    if (pathsChanged || modeChanged) {
      const nextExpanded = changedOnly ? collectAllAncestorDirPaths(paths) : [...savedExpanded];
      prevPathsRef.current = paths;
      prevChangedOnlyRef.current = changedOnly;
      restoringExpansion.current = true;
      try {
        model.resetPaths(paths, { initialExpandedPaths: nextExpanded });
        if (!changedOnly) collapseImplicitAncestors(model, savedExpanded);
      } finally {
        restoringExpansion.current = false;
      }
    }
    const folder = activePath?.endsWith("/");
    const target = folder && activePath ? rowShowing(model, activePath)?.path : activePath;
    const currentSelected = model.getSelectedPaths();
    if (currentSelected.length === 1 && currentSelected[0] === target) return;
    for (const selected of currentSelected) {
      if (selected !== target) model.getItem(selected)?.deselect();
    }
    const item = target ? model.getItem(target) : null;
    if (item && (folder || !item.isDirectory())) item.select();
  }, [model, activePath, paths, changedOnly, savedExpanded]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    model.setSearch(trimmed.length > 0 ? trimmed : null);
  }, [model, searchQuery]);

  useEffect(() => {
    let previous = "";
    const notifyAndPersist = () => {
      const dirs = visibleDirectories(model);
      const hasSubfolders = dirs.some(
        (dir) => dir.isExpanded && !rootDirSetRef.current.has(dir.path),
      );
      onExpandedCountChangeRef.current?.(hasSubfolders);

      if (
        !restoringExpansion.current &&
        !changedOnlyRef.current &&
        searchQueryRef.current.trim().length === 0
      ) {
        for (const dir of dirs) {
          if (dir.isExpanded) savedExpanded.add(dir.path);
          else savedExpanded.delete(dir.path);
        }
        const next = JSON.stringify([...savedExpanded]);
        if (next !== previous) {
          previous = next;
          try {
            sessionStorage.setItem(storageKey, next);
          } catch {}
        }
      }
    };

    notifyAndPersist();
    return model.subscribe(notifyAndPersist);
  }, [model, storageKey, savedExpanded]);

  useEffect(() => {
    if (!reveal || !revealPath) return;
    let focusFrame: number | undefined;
    const frame = requestAnimationFrame(() => {
      for (const path of [...ancestorDirPaths(revealPath), revealPath]) {
        const item = model.getItem(path);
        if (isDirectoryHandle(item) && !item.isExpanded()) item.expand();
      }
      const row = rowShowing(model, revealPath);
      if (!row) return;
      const item = model.getItem(row.path);
      if (isDirectoryHandle(item)) {
        if (!item.isExpanded()) item.expand();
        item.select();
      }
      model.scrollToPath(row.path, { focus: true, offset: "center" });
      const focusWhenDrawn = (frames: number) => {
        focusFrame = requestAnimationFrame(() => {
          if (!focusTreeRow(model, row.path) && frames > 0) focusWhenDrawn(frames - 1);
        });
      };
      focusWhenDrawn(ROW_DRAW_FRAMES);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
    };
  }, [model, reveal, revealPath]);

  useImperativeHandle(
    ref,
    () => ({
      collapseAll() {
        if (!changedOnlyRef.current) {
          savedExpanded.clear();
          for (const root of rootDirs) savedExpanded.add(root);
        }
        model.resetPaths(prevPathsRef.current, { initialExpandedPaths: rootDirs });
      },
      focusTree() {
        if (!model.getFocusedItem()) model.focusFirstItem();
        if (!focusTreeRow(model, model.getFocusedPath()))
          treeElement(model)?.focus({ preventScroll: true });
      },
    }),
    [model, rootDirs, savedExpanded],
  );

  const handleHostClick = (event: MouseEvent<HTMLElement>) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const itemPath = pathUnder(event);
    if (itemPath && !itemPath.endsWith("/")) onOpenPathRef.current(itemPath);
  };

  const handleHostContextMenu = (event: MouseEvent<HTMLElement>) => {
    const itemPath = pathUnder(event);
    if (itemPath) onPathMenu(event, itemPath);
  };

  const handleHostKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    const focused = model.getFocusedItem();
    if (!focused) return;
    event.preventDefault();
    event.stopPropagation();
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
      onContextMenu={handleHostContextMenu}
      onKeyDownCapture={handleHostKeyDown}
    />
  );
}
