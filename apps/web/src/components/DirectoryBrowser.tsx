import { AddIcon, CheckIcon, FolderIcon } from "@earendil-works/elanor-icons-react";
import type { ListDirectoriesResponse } from "@eevee/protocol";
import { useI18n } from "../lib/i18n.ts";
import {
  hasWorkspacePath,
  sameWorkspacePath,
  splitPathBreadcrumbs,
} from "../lib/workspace-paths.ts";
import { EvTooltip } from "./EvTooltip.tsx";

export type DirectoryBrowserProps = {
  readonly listing: ListDirectoriesResponse | null;
  readonly loading: boolean;
  readonly error?: string;
  readonly selectedWorkspaces: readonly string[];
  readonly activeIndex: number;
  readonly disabled?: boolean;
  readonly onNavigate: (dirPath: string) => void;
  readonly onAddDirectory: (dirPath: string) => void;
};

export function DirectoryBrowser({
  listing,
  loading,
  error,
  selectedWorkspaces,
  activeIndex,
  disabled = false,
  onNavigate,
  onAddDirectory,
}: DirectoryBrowserProps) {
  const { t } = useI18n();

  if (listing === null) {
    if (!error) return null;
    return (
      <div className="ev-dir-browser">
        <div className="ev-dir-browser-empty">
          <p className="ev-inline-error">{t("project.workspace.listError", { error })}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="ev-dir-browser">
      <div className="ev-dir-browser-header">
        <div className="ev-dir-browser-nav">
          {listing.roots.map((root) => {
            const isActive = sameWorkspacePath(listing.resolvedDir, root.path);
            return (
              <button
                key={root.path}
                type="button"
                className="ev-dir-browser-pill"
                data-active={isActive || undefined}
                disabled={disabled}
                onClick={() => onNavigate(root.path)}
              >
                {root.name}
              </button>
            );
          })}
          {listing.parentDir !== null && (
            <EvTooltip content={t("project.workspace.parentDir")} side="top">
              <button
                type="button"
                className="ev-dir-browser-pill"
                disabled={disabled}
                onClick={() => {
                  if (listing.parentDir) onNavigate(listing.parentDir);
                }}
              >
                ..
              </button>
            </EvTooltip>
          )}
        </div>
        <div className="ev-dir-browser-current">
          <div className="ev-mono ev-dir-browser-breadcrumbs">
            {splitPathBreadcrumbs(listing.resolvedDir).map((crumb, idx, all) => {
              const isLast = idx === all.length - 1;
              const sep = listing.resolvedDir.includes("\\") ? "\\" : "/";
              const showSep = !isLast && crumb.label !== "/";
              return (
                <span key={crumb.path} className="ev-dir-browser-crumb-item">
                  <EvTooltip content={crumb.path} side="top">
                    <button
                      type="button"
                      className="ev-dir-browser-crumb"
                      data-current={isLast || undefined}
                      disabled={disabled}
                      onClick={() => onNavigate(crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  </EvTooltip>
                  {showSep && (
                    <span className="ev-dir-browser-crumb-sep" aria-hidden="true">
                      {sep}
                    </span>
                  )}
                </span>
              );
            })}
          </div>
          {hasWorkspacePath(selectedWorkspaces, listing.resolvedDir) ? (
            <span className="ev-dir-browser-added-badge">
              <CheckIcon width={12} height={12} />
              {t("project.workspace.added")}
            </span>
          ) : (
            <button
              type="button"
              className="ev-dir-browser-add-btn"
              disabled={disabled}
              onClick={() => onAddDirectory(listing.resolvedDir)}
            >
              <AddIcon width={12} height={12} />
              {t("project.workspace.addCurrent")}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="ev-dir-browser-empty">
          <p className="ev-inline-error">{t("project.workspace.listError", { error })}</p>
        </div>
      )}

      <div className="ev-dir-browser-list">
        {listing.entries.length === 0 ? (
          <div className="ev-dir-browser-empty">
            {loading ? t("common.loading") : t("project.workspace.emptySubdirs")}
          </div>
        ) : (
          listing.entries.map((entry, index) => {
            const alreadyAdded = hasWorkspacePath(selectedWorkspaces, entry.path);
            return (
              <div
                key={entry.path}
                className="ev-dir-browser-row"
                data-highlighted={index === activeIndex || undefined}
              >
                <button
                  type="button"
                  className="ev-dir-browser-open"
                  disabled={disabled}
                  onClick={() => onNavigate(entry.path)}
                >
                  <FolderIcon width={14} height={14} className="ev-dir-browser-folder-icon" />
                  <span className="ev-truncate ev-dir-browser-name">{entry.name}</span>
                </button>
                {alreadyAdded ? (
                  <span className="ev-dir-browser-added-badge">
                    <CheckIcon width={12} height={12} />
                    {t("project.workspace.added")}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ev-dir-browser-add-btn"
                    disabled={disabled}
                    onClick={() => onAddDirectory(entry.path)}
                  >
                    <AddIcon width={12} height={12} />
                    {t("project.workspace.addPath")}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
