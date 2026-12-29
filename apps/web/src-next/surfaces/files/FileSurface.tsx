import { MAX_PREVIEW_BYTES } from "@eevee/protocol";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { client, requestRaw } from "../../lib/client.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useQuery } from "../../lib/use-query.ts";
import { useProjectRoute } from "../../router-store.ts";
import { EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";

export function FileSurface({ active }: SurfaceProps) {
  const { projectId, ws, path } = useProjectRoute();
  const key = [projectId, ws, path].join("/");
  const locale = useLocale();
  const { data, error, refresh } = useQuery(key, active && !!path, async (signal) => {
    if (!path) return null;
    const resolved = await client.resolveProjectFile(projectId, { path, workspace: ws }, signal);
    if (!("file" in resolved) || resolved.file.size > MAX_PREVIEW_BYTES) return null;
    const { file } = resolved;
    if (/^(image|video|audio|font)\//.test(file.mimeType)) return null;
    const params = new URLSearchParams({ workspace: file.workspace, relPath: file.path });
    const response = await requestRaw(`/projects/${projectId}/files/raw?${params}`, {
      signal,
    });
    const text = await response.text();
    return text.includes("\0") ? null : text;
  });
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(key, scroll, active && data !== undefined);
  return (
    <div className="panel-scroll panel-inset" ref={scroll}>
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
      {!path ? (
        <EmptyState title={pickLabel(locale, "选择文件", "Select a file")} />
      ) : data === null ? (
        <EmptyState title={pickLabel(locale, "暂不支持预览此文件", "Preview unavailable")} />
      ) : data === undefined ? (
        !error && <Spinner />
      ) : (
        <pre className="panel-prose" style={{ fontFamily: "var(--font-mono)" }}>
          {data}
        </pre>
      )}
    </div>
  );
}
