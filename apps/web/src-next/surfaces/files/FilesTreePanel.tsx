import { FileText } from "lucide-react";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useQuery } from "../../lib/use-query.ts";
import { formatHash } from "../../route.ts";
import { useProjectRoute } from "../../router-store.ts";
import { EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import "./tree.css";

export function FilesTreePanel({ active }: SurfaceProps) {
  const { projectId, view, path, ws } = useProjectRoute();
  const { data, error, refresh } = useQuery(projectId, active, (signal) =>
    client.listProjectFiles(projectId, { limit: 80, signal }),
  );
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/tree`, scroll, active && !!data);
  return (
    <div className="panel-stack project-files">
      <h2 className="panel-meta">{pickLabel(locale, "工作区文件", "Workspace files")}</h2>
      <div className="panel-scroll" ref={scroll}>
        {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
        {!data && !error && <Spinner />}
        {data && !data.files.length && (
          <EmptyState title={pickLabel(locale, "暂无文件", "No files")} />
        )}
        {data?.files.map((file) => (
          <a
            className="panel-row"
            key={`${file.workspace}/${file.path}`}
            title={file.label}
            aria-current={
              view === "file" && file.path === path && file.workspace === ws ? "page" : undefined
            }
            href={formatHash({ projectId, view: "file", path: file.path, ws: file.workspace })}
          >
            <FileText size={14} aria-hidden="true" />
            <span>{file.path}</span>
          </a>
        ))}
      </div>
    </div>
  );
}
