import type { ProjectId, Workspace } from "@eevee/protocol";
import {
  Atom,
  Braces,
  ChevronDown,
  ChevronRight,
  File,
  FileDiff,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Hash,
} from "lucide-react";
import type { KeyboardEvent } from "react";
import { fileNameParts } from "../../lib/file-name.ts";
import { formatHash } from "../../route.ts";
import { navigate } from "../../router-store.ts";
import { MenuButton, type MenuItem } from "../../ui/index.ts";
import { fileActions } from "./file-actions.tsx";
import { useLabels } from "./labels.ts";
import { absolutePath, basename, type TreeRow } from "./tree-model.ts";

function NameText({ name }: { name: string }) {
  const { head, tail } = fileNameParts(name);
  if (!tail) return <span className="ft-name">{name}</span>;
  return (
    <span className="ft-name ft-split">
      <span className="ft-head">{head}</span>
      <span className="ft-tail">{tail}</span>
    </span>
  );
}

function FileIcon({ name }: { name: string }) {
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^(ts|js|mjs|cjs|mts|cts|py)$/.test(ext))
    return (
      <span className="ft-ext" aria-hidden="true">
        {ext.slice(-2).toUpperCase()}
      </span>
    );
  const Icon = /^(tsx|jsx)$/.test(ext)
    ? Atom
    : ext === "css"
      ? Hash
      : /^json/.test(ext)
        ? Braces
        : /^(txt|md|markdown|pdf)$/.test(ext)
          ? FileText
          : /^(svg|jpg|png|webp)$/.test(ext)
            ? FileImage
            : File;
  return (
    <Icon
      size={14}
      className={`ft-icon ft-${ext.match(/^[a-z]+$/)?.[0] ?? "file"}`}
      aria-hidden="true"
    />
  );
}
function FolderChain({ name }: { name: string }) {
  const segments = name.split("/");
  const tail = segments.length >= 4 ? -2 : -1;
  const middle = segments.slice(1, tail).join("/");
  return (
    <span className="ft-name ft-chain">
      <span>{segments[0]}</span>/
      {middle && (
        <>
          <span className="ft-middle">{middle}</span>/
        </>
      )}
      <span dir="rtl">
        <bdi dir="ltr">{segments.slice(tail).join("/")}</bdi>
      </span>
    </span>
  );
}
function SearchLocation({ row, root }: { row: TreeRow; root: Workspace }) {
  const prefix = row.label.slice(0, -row.path.length);
  const directory = row.path.slice(0, -row.name.length - 1);
  if (!directory)
    return (
      <span className="ft-detail">
        <span>{prefix.slice(0, -1) || basename(root.path)}</span>
      </span>
    );
  return (
    <span className="ft-detail">
      {prefix && <span>{prefix}</span>}
      <span dir="rtl">
        <bdi dir="ltr">{directory}</bdi>
      </span>
    </span>
  );
}
export function fileRoute(projectId: ProjectId, row: TreeRow, diff: boolean) {
  return {
    projectId,
    view: "file",
    ws: row.workspace,
    path: row.path,
    mode: diff || row.status === "D" ? "diff" : undefined,
  } as const;
}

export function TreeItem({
  row,
  projectId,
  root,
  filtered,
  match,
  isCurrent,
  isOpen,
  changedOnly,
  tabIndex,
  onFocus,
  onKeyDown,
  toggle,
  open,
  step,
}: {
  row: TreeRow;
  projectId: ProjectId;
  root: Workspace;
  filtered: boolean;
  match: boolean;
  isCurrent: boolean;
  isOpen: boolean;
  changedOnly: boolean;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  toggle: (row: TreeRow) => void;
  open: (row: TreeRow) => void;
  step: number;
}) {
  const t = useLabels();
  const props = {
    "data-row-id": row.id,
    role: "treeitem",
    "aria-selected": isCurrent,
    "aria-level": row.depth + 1,
    tabIndex,
    onKeyDown,
    onFocus,
    style: {
      paddingInlineStart: filtered
        ? 7
        : `calc(${row.directory ? 4 : 21}px + min(${row.depth} * var(--ft-indent), var(--ft-indent-max, 34%)))`,
    },
    className: "ft-node",
  };
  if (row.notice) {
    const action = ["load", "more", "moreLimited", "retry", "refresh"].includes(row.notice);
    const label = t.directory[row.notice];
    return (
      <div role="none" className="ft-row" style={{ height: step }}>
        <button
          {...props}
          className="ft-node ft-page"
          title={label}
          type="button"
          aria-disabled={!action}
          onClick={() => {
            if (action) toggle(row);
          }}
        >
          <span className="ft-name" aria-live="polite">
            {label}
          </span>
        </button>
      </div>
    );
  }
  const path = row.path ? absolutePath(root.path, row.path) : root.path;
  const title = row.status ? `${path} · ${t.git[row.status]}` : path;
  const prefix = row.label.slice(0, -row.path.length);
  const directory = row.path.slice(0, -row.name.length - 1);
  const location = directory ? `${prefix}${directory}` : prefix.slice(0, -1) || basename(root.path);
  const accessibleName = [row.name, filtered ? location : "", row.status ? t.git[row.status] : ""]
    .filter(Boolean)
    .join(" · ");
  const actions: MenuItem[] = [];
  if (!row.directory && row.status !== "D")
    actions.push({
      label: t.open,
      icon: <FileText size={15} />,
      onSelect: () => navigate(fileRoute(projectId, row, false)),
    });
  if (row.status)
    actions.push({
      label: t.showDiff,
      icon: <FileDiff size={15} />,
      onSelect: () => navigate(fileRoute(projectId, row, true)),
    });
  actions.push(...fileActions(t, projectId, root, row, row.directory, row.status === "D"));

  const FolderIcon = isOpen ? FolderOpen : Folder;
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  return (
    <div
      className="ft-row"
      data-ignored={row.ignored || undefined}
      style={{ height: step }}
      data-active={isCurrent || undefined}
      data-match={match || undefined}
      role="none"
      onContextMenu={(event) => {
        event.preventDefault();
        event.currentTarget.querySelector<HTMLButtonElement>(".ft-row-actions")?.click();
      }}
    >
      {row.directory ? (
        <button
          {...props}
          title={title}
          aria-label={
            row.ignored ? `${row.name} · ${t.ignored}` : row.chain ? row.label : undefined
          }
          type="button"
          aria-expanded={isOpen}
          onClick={() => toggle(row)}
        >
          <Chevron size={13} />
          <FolderIcon size={15} />
          {row.chain ? <FolderChain name={row.name} /> : <NameText name={row.name} />}
        </button>
      ) : (
        <a
          {...props}
          title={title}
          aria-label={accessibleName}
          href={formatHash(fileRoute(projectId, row, changedOnly))}
          aria-current={isCurrent ? "page" : undefined}
          onClick={(event) => {
            if (
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey ||
              event.button !== 0
            )
              return;
            event.preventDefault();
            open(row);
          }}
        >
          <FileIcon name={row.name} />
          <span className="ft-file">
            <NameText name={row.name} />
            {filtered && <SearchLocation row={row} root={root} />}
          </span>
          {row.status && (
            <span className="ft-git" data-code={row.status} aria-hidden="true">
              {row.status}
            </span>
          )}
        </a>
      )}
      <MenuButton
        label={`${t.fileMenu} · ${row.label}`}
        size="sm"
        tabIndex={props.tabIndex}
        className="ft-row-actions"
        heading={path}
        items={actions}
      />
    </div>
  );
}
