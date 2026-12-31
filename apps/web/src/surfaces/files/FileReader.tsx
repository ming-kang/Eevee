import {
  API_PREFIX,
  MAX_PREVIEW_BYTES,
  projectFileRoots,
  type WorkspaceFile,
  type WorkspaceGitStatus,
} from "@eevee/protocol";
import {
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Download,
  ListTree,
  Pencil,
  RefreshCw,
  Search,
  UnfoldVertical,
  WrapText,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { FilePreview } from "../../file-preview/FilePreview.tsx";
import { isRichPreview } from "../../file-preview/formats.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { useAction } from "../../lib/workbench-actions.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useProjects } from "../../store/projects-store.ts";
import {
  Button,
  EmptyState,
  ErrorBanner,
  IconButton,
  MenuButton,
  type MenuItem,
  SegmentedControl,
  Spinner,
} from "../../ui/index.ts";
import { readingMode } from "./anchors.ts";
import type { CodeOptions, ReadingTools } from "./CodeReader.tsx";
import { DiffMedia } from "./DiffMedia.tsx";
import { Discussions } from "./Discussions.tsx";
import { DocumentPath } from "./DocumentPath.tsx";
import type { DocumentId, Draft } from "./drafts.ts";
import { copy, downloadFile, fileActions, rawPath } from "./file-actions.tsx";
import { useLabels } from "./labels.ts";
import { MarkdownReader } from "./MarkdownReader.tsx";
import {
  type Encoding,
  encodings,
  hasSource,
  isImage,
  isMarkdown,
  pageBytes,
  readText,
} from "./text.ts";
import { absolutePath } from "./tree-model.ts";

const CodeReader = lazy(() => import("./CodeReader.tsx"));
type Props = {
  id: DocumentId;
  file: WorkspaceFile;
  git?: WorkspaceGitStatus[];
  pulse: number;
  refresh: () => void;
  edit: (draft: Draft) => void;
};
export function FileReader({ id, file, git, pulse, refresh, edit }: Props) {
  const { projectId, workspace, path } = id;
  const { mimeType, size } = file;
  const t = useLabels();
  const project = useProjects().projects.find((item) => item.id === projectId);
  const root = project
    ? projectFileRoots(project).find((item) => item.key === workspace)
    : undefined;
  const route = useProjectRoute();
  const changes = useMemo(
    () =>
      git?.flatMap((repo) =>
        repo.isGitRepo
          ? repo.entries.map((entry) => ({ ...entry, workspace: repo.workspace }))
          : [],
      ) ?? [],
    [git],
  );
  const at = changes.findIndex((entry) => entry.workspace === workspace && entry.relPath === path);
  const status = changes[at]?.status;
  const deleted = status === "D";
  const url = rawPath(projectId, id);
  const markdown = isMarkdown(path, mimeType);
  const html = mimeType === "text/html";
  const rich = !markdown && !html && isRichPreview(path, mimeType);
  const source =
    hasSource(mimeType) || markdown || (!rich && mimeType === "application/octet-stream");
  const large = size > MAX_PREVIEW_BYTES;
  const preview = rich ? !large || !source || isImage(mimeType) : (markdown || html) && !large;
  const diff = route.mode === "diff" || deleted || !!route.revision;
  const mode = diff
    ? "diff"
    : preview && (!source || (!route.line && route.mode !== "source"))
      ? "preview"
      : "source";
  const modes = [
    ...(!deleted && preview ? [{ value: "preview", label: t.preview }] : []),
    ...(!deleted && source ? [{ value: "source", label: t.source }] : []),
    ...(diff || status ? [{ value: "diff", label: t.diff }] : []),
  ];
  const [options, setOptions] = useState<CodeOptions>({ wrap: true, split: false, expand: false });
  const toolbar = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const node = toolbar.current;
    if (!node || !diff) return;
    const observer = new ResizeObserver(() => setWide(node.clientWidth >= 680));
    observer.observe(node);
    return () => observer.disconnect();
  }, [diff]);
  const [counts, publish] = useState<{ added: number; deleted: number }>();
  const tools = useRef<ReadingTools>(null);
  const [outline, setOutline] = useState<MenuItem[]>([]);
  const [encoding, setEncoding] = useState<Encoding>();
  const [part, setPart] = useState(0);
  const pages = Math.ceil(size / pageBytes);
  const page = Math.max(0, Math.min(part, pages - 1));
  const textView = (mode === "source" && source) || (mode === "preview" && markdown);
  const document = useQuery(
    `${url}/${root?.binding}/${encoding}/${page}/${large}`,
    textView,
    async (signal) =>
      (await readText(url, signal, encoding, large ? { part: page, size } : undefined)) ?? null,
  );
  const patch = useQuery(url, diff, (signal) =>
    client.getWorkspaceGitDiff(projectId, { workspace, relPath: path }, signal),
  );
  const [checked, setChecked] = useState(pulse);
  useEffect(() => {
    if (checked === pulse) return;
    setChecked(pulse);
    if (diff) patch.refresh();
    else if (textView) document.refresh();
  }, [checked, pulse, diff, textView, patch.refresh, document.refresh]);
  const text = textView ? document.data?.text : undefined;
  const mtimeMs = document.data?.mtimeMs;
  const sha256 = document.data?.sha256;
  const data = diff ? patch.data : undefined;
  const readable = text !== undefined || !!(data && !data.binary);
  const searchable = (!!text && !large) || !!(data && !data.binary && counts);
  useAction(
    "find-file-content",
    (event) => {
      if (!tools.current) return;
      event.preventDefault();
      tools.current.find();
    },
    searchable,
  );
  if (!root) return <EmptyState title={t.missing} />;
  function step(delta: number) {
    const next = changes[at + delta];
    if (next)
      navigate({ projectId, view: "file", ws: next.workspace, path: next.relPath, mode: "diff" });
  }
  const actions: MenuItem[] = [];
  const startEditing =
    !large &&
    text !== undefined &&
    mtimeMs !== undefined &&
    sha256 !== undefined &&
    !document.data?.encoding
      ? () => edit({ text, mtimeMs, sha256, binding: root.binding, workspace, path })
      : undefined;
  if (text !== undefined)
    actions.push({
      label: large ? t.copyPart : t.copyContent,
      icon: <Copy size={15} />,
      onSelect: () => void copy(t, text),
    });
  if (data && !data.binary) {
    if (data.diff || data.newContent != null || data.oldContent != null)
      actions.push({
        label: t.copyDiff,
        icon: <Copy size={15} />,
        onSelect: async () => {
          const patch =
            data.diff ||
            (await import("diff")).createTwoFilesPatch(
              data.prevRelPath ?? path,
              path,
              data.oldContent ?? "",
              data.newContent ?? "",
            );
          await copy(t, patch);
        },
      });
    if (wide && counts)
      actions.push({
        label: options.split ? t.unified : t.split,
        icon: <Columns2 size={15} />,
        onSelect: () => setOptions({ ...options, split: !options.split }),
      });
    if (counts && data.oldContent != null && data.newContent != null)
      actions.push({
        label: options.expand ? t.fold : t.expand,
        icon: <UnfoldVertical size={15} />,
        onSelect: () => setOptions({ ...options, expand: !options.expand }),
      });
    if (changes.length > 1 && at >= 0)
      actions.push(
        {
          label: t.previousChange,
          icon: <ChevronLeft size={15} />,
          disabled: at === 0,
          onSelect: () => step(-1),
        },
        {
          label: t.nextChange,
          icon: <ChevronRight size={15} />,
          disabled: at === changes.length - 1,
          onSelect: () => step(1),
        },
      );
  }
  if (mode !== "preview" && readable)
    actions.push({
      label: options.wrap ? t.noWrap : t.wrap,
      icon: <WrapText size={15} />,
      onSelect: () => setOptions({ ...options, wrap: !options.wrap }),
    });
  if (actions.length) actions.push("separator");
  actions.push(...fileActions(t, projectId, root, file, false, deleted));
  if (!deleted)
    actions.push({
      label: t.download,
      icon: <Download size={15} />,
      onSelect: () => downloadFile(projectId, id),
    });
  actions.push({ label: t.refresh, icon: <RefreshCw size={15} />, onSelect: refresh });
  function body() {
    if (diff) {
      if (patch.error !== undefined)
        return <ErrorBanner error={patch.error} onRetry={patch.refresh} />;
      if (!data)
        return (
          <div className="fp-loading">
            <Spinner />
          </div>
        );
      if (data.binary)
        return isImage(mimeType) ? (
          <DiffMedia id={id} data={data} />
        ) : (
          <EmptyState title={t.binary} />
        );
    } else if (mode === "preview" && rich) {
      return (
        <FilePreview
          key={`${root?.binding}:${pulse}`}
          {...id}
          mimeType={mimeType}
          size={size}
          active
        />
      );
    } else if (mode === "preview" && html) {
      const src = `${API_PREFIX}/projects/${projectId}/files/serve/${workspace}/${path.split("/").map(encodeURIComponent).join("/")}`;
      return (
        <iframe
          src={src}
          key={pulse}
          title={file.name}
          sandbox="allow-scripts allow-forms allow-modals allow-downloads"
          referrerPolicy="no-referrer"
          className="fp-html"
        />
      );
    } else {
      if (document.error !== undefined)
        return (
          <ErrorBanner title={t.readError} error={document.error} onRetry={document.refresh} />
        );
      if (textView && document.data === undefined)
        return (
          <div className="fp-loading">
            <Spinner />
          </div>
        );
      if (text === undefined)
        return (
          <EmptyState
            title={t.unsupported}
            action={<Button onClick={() => downloadFile(projectId, id)}>{t.download}</Button>}
          />
        );
      if (large)
        return (
          <pre className="fp-large panel-scroll" data-wrap={options.wrap} key={page}>
            {text}
          </pre>
        );
      if (mode === "preview")
        return <MarkdownReader id={id} text={text} tools={tools} outline={setOutline} />;
    }
    return (
      <Suspense
        fallback={
          <div className="fp-loading">
            <Spinner />
          </div>
        }
      >
        <CodeReader
          key={mode}
          projectId={projectId}
          file={file}
          text={text}
          diff={data}
          options={{ ...options, split: wide && options.split }}
          tools={tools}
          publish={publish}
          line={route.line}
          revision={route.revision}
        />
      </Suspense>
    );
  }
  return (
    <>
      <div className="fp-toolbar fp-reader-toolbar" ref={toolbar}>
        <div className="fp-location">
          <DocumentPath id={id} />
          {diff && counts && (
            <div className="fp-counts">
              <span title={t.after}>+{counts.added}</span>
              <span title={t.before}>−{counts.deleted}</span>
            </div>
          )}
          {outline.length > 1 && (
            <MenuButton label={t.outline} size="sm" items={outline}>
              <ListTree size={15} />
            </MenuButton>
          )}
          <Discussions id={id} text={text} pulse={pulse} />
        </div>
        <div className="fp-reader-tools">
          {searchable && (
            <IconButton size="sm" title={t.find} onClick={() => tools.current?.find()}>
              <Search size={15} />
            </IconButton>
          )}
          {startEditing && (
            <IconButton size="sm" title={t.edit} onClick={startEditing}>
              <Pencil size={15} />
            </IconButton>
          )}
          {modes.length > 1 && (
            <SegmentedControl
              className="fp-modes"
              label={t.modes}
              options={modes}
              value={mode}
              onChange={(mode) =>
                navigate({ ...route, ...readingMode(mode, route, tools.current?.selection) })
              }
            />
          )}
          <MenuButton
            label={t.fileMenu}
            heading={<bdi className="fp-full-path">{absolutePath(root.path, path)}</bdi>}
            items={actions}
          />
        </div>
      </div>
      {data?.prevRelPath && (
        <div className="fp-notice">
          {t.renamed} · {data.prevRelPath}
        </div>
      )}
      {deleted && <div className="fp-notice">{t.deleted}</div>}
      {data?.truncated && (
        <div className="fp-notice" role="status">
          {t.truncated}
        </div>
      )}
      {textView && document.data?.encoding && (
        <label className="fp-notice">
          {t.encoding}
          <select
            value={document.data.encoding}
            onChange={(event) => setEncoding(encodings.find((item) => item === event.target.value))}
          >
            {encodings.map((item) => (
              <option value={item} key={item}>
                {item.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
      )}
      {textView && large && (
        <div className="fp-notice">
          <span role="status">
            {t.large} · {page + 1} / {pages}
          </span>
          <IconButton size="sm" title={t.first} disabled={page === 0} onClick={() => setPart(0)}>
            <ChevronFirst size={15} />
          </IconButton>
          <IconButton
            size="sm"
            title={t.prev}
            disabled={page === 0}
            onClick={() => setPart(page - 1)}
          >
            <ChevronLeft size={15} />
          </IconButton>
          <IconButton
            size="sm"
            title={t.next}
            disabled={page + 1 === pages}
            onClick={() => setPart(page + 1)}
          >
            <ChevronRight size={15} />
          </IconButton>
          <IconButton
            size="sm"
            title={t.last}
            disabled={page + 1 === pages}
            onClick={() => setPart(pages - 1)}
          >
            <ChevronLast size={15} />
          </IconButton>
          {route.line && <span>{t.largeLine}</span>}
        </div>
      )}
      {body()}
    </>
  );
}
