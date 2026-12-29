import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { OpenChange } from "./document-change-steps.tsx";
import { FilePreview } from "./document-file-preview.tsx";
import type { LeaveDocument } from "./document-leave.tsx";
import { documentLocation } from "./document-preview.ts";
import { type FileFocus, fileFocusMatchesFile } from "./document-quote.ts";
import { type DocumentTab, documentTabId, isTabBound } from "./document-tabs.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { Annotation, Quote } from "./quote.ts";
import type { WorkspaceChange } from "./workspace-changes.ts";
import type { WorkspaceGit } from "./workspace-git.ts";

const MAX_MOUNTED_FILE_TABS = 5;

export const Documents = memo(function Documents({
  project,
  tabs,
  active,
  dirty,
  git,
  hidden,
  inert,
  pulse,
  changes,
  openChange,
  leave,
  close,
  back,
  quote,
  ask,
  fileFocus,
  children,
}: {
  project: ProjectSummary;
  tabs: readonly DocumentTab[];
  active?: string;
  dirty: ReadonlySet<string>;
  git: WorkspaceGit;
  hidden: boolean;
  inert: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  back: () => void;
  quote?: Quote;
  ask: (item: Annotation) => void;
  fileFocus?: FileFocus;
  children?: ReactNode;
}) {
  const shownPane = useRef<HTMLDivElement>(null);
  const shown = useRef(active);
  useEffect(() => {
    if (shown.current === active) return;
    shown.current = active;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        shownPane.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (active && recent[0] !== active)
    setRecent([active, ...recent.filter((id) => id !== active)].slice(0, MAX_MOUNTED_FILE_TABS));
  return (
    <div className="documents pane" hidden={hidden} inert={inert}>
      {children}
      {tabs.map((tab) => {
        const id = documentTabId(tab);
        const selected = id === active;
        if (!(selected || dirty.has(id) || recent.includes(id))) return null;
        return (
          <div
            key={id}
            ref={selected ? shownPane : undefined}
            className="pane"
            tabIndex={-1}
            hidden={!selected}
          >
            <PanelBoundary resetKeys={[project.id, active]}>
              <DocumentPane
                projectId={project.id}
                tab={tab}
                location={documentLocation(tab.root.path, tab.file.path, project.workspaces)}
                key={tab.root.binding}
                removed={!isTabBound(project.workspaces, tab)}
                git={git}
                leave={leave}
                close={close}
                back={back}
                quote={selected && !hidden && !inert ? quote : undefined}
                ask={ask}
                active={selected && !hidden}
                pulse={pulse}
                changes={changes}
                openChange={openChange}
                fileFocus={fileFocus}
              />
            </PanelBoundary>
          </div>
        );
      })}
    </div>
  );
});

function DocumentPane({
  tab,
  git,
  fileFocus,
  back,
  ...rest
}: {
  projectId: ProjectId;
  tab: DocumentTab;
  location: string;
  removed: boolean;
  git: WorkspaceGit;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  back: () => void;
  quote?: Quote;
  ask: (item: Annotation) => void;
  active: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  fileFocus?: FileFocus;
}) {
  const file = useMemo(() => ({ ...tab.file, workspace: tab.root.key }), [tab.file, tab.root.key]);
  const info = git.byWorkspace.get(file.workspace);
  const focus = fileFocus && fileFocusMatchesFile(fileFocus, file) ? fileFocus : undefined;
  return (
    <FilePreview
      {...rest}
      directory={tab.root.path}
      binding={tab.root.binding}
      file={file}
      id={documentTabId(tab)}
      gitStatus={
        git.pending ? "pending" : info?.isGitRepo ? info.statusByPath.get(tab.file.path) : undefined
      }
      onGitRefresh={info?.isGitRepo ? git.refresh : undefined}
      visit={tab.visit}
      focus={focus}
      back={focus && back}
    />
  );
}
