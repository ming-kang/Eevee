import { AddIcon, CloseIcon, FolderIcon, FolderOpenIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, IconButton, Input } from "@earendil-works/elanor-react";
import type { ListDirectoriesResponse } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { useI18n } from "../lib/i18n.ts";
import { useAbortableAsync } from "../lib/useAbortableAsync.ts";
import {
  ABSOLUTE_OR_HOME_PATH,
  mergeWorkspacePaths,
  promotePrimaryWorkspace,
  resolveQueryPath,
  sameWorkspacePath,
  workspaceFolderName,
} from "../lib/workspace-paths.ts";
import { DirectoryBrowser } from "./DirectoryBrowser.tsx";
import { EvTooltip } from "./EvTooltip.tsx";

export type WorkspacesFieldProps = {
  readonly value: readonly string[];
  readonly onChange: (next: string[]) => void;
  readonly pendingPath: string;
  readonly onPendingPathChange: (next: string) => void;
  readonly disabled?: boolean;
  readonly defaultOpenBrowser?: boolean;
  readonly minItems?: number;
};

export function WorkspacesField({
  value,
  onChange,
  pendingPath,
  onPendingPathChange,
  disabled = false,
  defaultOpenBrowser = false,
  minItems = 0,
}: WorkspacesFieldProps) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [browserOpen, setBrowserOpen] = useState(defaultOpenBrowser);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [listing, setListing] = useState<ListDirectoriesResponse | null>(null);
  const [loadingDirs, setLoadingDirs] = useState(false);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [activeIndex, setActiveIndex] = useState(-1);
  const hasLoadedRef = useRef(false);
  const inputWrapRef = useRef<HTMLDivElement | null>(null);
  const { run: runListDirs, abort: abortListDirs } = useAbortableAsync();

  const effectiveQueryPath = resolveQueryPath(pendingPath, browsePath);

  useEffect(() => {
    if (!browserOpen || disabled) {
      abortListDirs();
      return;
    }
    const delay = hasLoadedRef.current ? 100 : 0;
    const timer = window.setTimeout(() => {
      setLoadingDirs(true);
      setListError(undefined);
      void runListDirs((signal) =>
        api.listDirectories(effectiveQueryPath ? { path: effectiveQueryPath } : undefined, signal),
      )
        .then((res) => {
          if (!res) return;
          hasLoadedRef.current = true;
          setListing(res);
          setBrowsePath((prev) => prev ?? res.resolvedDir);
          setActiveIndex(-1);
          setLoadingDirs(false);
        })
        .catch((err) => {
          setListError(err instanceof Error ? err.message : String(err));
          setLoadingDirs(false);
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      abortListDirs();
    };
  }, [browserOpen, disabled, effectiveQueryPath, runListDirs, abortListDirs]);

  const navigateDirectory = (dirPath: string) => {
    setBrowsePath(dirPath);
    onPendingPathChange("");
  };

  const addDirectory = (dirPath: string) => {
    const merged = mergeWorkspacePaths(value, dirPath);
    if (merged.added > 0) {
      onChange(merged.next);
      if (listing?.resolvedDir) {
        setBrowsePath(listing.resolvedDir);
      }
      if (pendingPath.trim().length > 0) {
        onPendingPathChange("");
      }
      setNotice(merged.hadDuplicate ? t("project.workspace.duplicate") : undefined);
    } else if (merged.hadDuplicate) {
      setNotice(t("project.workspace.duplicate"));
    }
  };

  const commitPending = () => {
    const trimmed = pendingPath.trim();
    if (!trimmed) return;
    const entries = listing?.entries ?? [];
    if (activeIndex >= 0 && entries[activeIndex]) {
      addDirectory(entries[activeIndex].path);
      return;
    }
    if (listing?.exactDirectory) {
      addDirectory(listing.exactDirectory);
      return;
    }
    if (!ABSOLUTE_OR_HOME_PATH.test(trimmed) && entries.length === 1 && entries[0]) {
      addDirectory(entries[0].path);
      return;
    }
    addDirectory(resolveQueryPath(trimmed, browsePath ?? listing?.resolvedDir) ?? trimmed);
  };

  const handlePick = async () => {
    if (disabled || picking) return;
    setPicking(true);
    setNotice(undefined);
    try {
      const lastDir = value[value.length - 1] ?? listing?.resolvedDir;
      const res = await api.pickDirectory({
        title: t("project.workspace.pick"),
        ...(lastDir ? { initialPath: lastDir } : {}),
      });
      if (!res.cancelled && res.path) {
        addDirectory(res.path);
      }
    } catch (err) {
      if (err instanceof EeveeApiError && err.error.code === "picker_unavailable") {
        setNotice(t("project.workspace.pickerUnavailable"));
        setBrowserOpen(true);
        inputWrapRef.current?.querySelector("input")?.focus();
      } else if (err instanceof EeveeApiError && err.error.code === "picker_busy") {
        setNotice(t("project.workspace.pickerBusy"));
      } else {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPicking(false);
    }
  };

  const handleRemove = (target: string) => {
    if (value.length <= minItems) {
      setNotice(t("project.workspace.atLeastOne"));
      return;
    }
    onChange(value.filter((item) => !sameWorkspacePath(item, target)));
    setNotice(undefined);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    const entries = listing?.entries ?? [];
    if (event.key === "ArrowDown" && browserOpen && entries.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % entries.length);
      return;
    }
    if (event.key === "ArrowUp" && browserOpen && entries.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? entries.length - 1 : prev - 1));
      return;
    }
    if (
      event.key === "Tab" &&
      browserOpen &&
      entries.length > 0 &&
      (activeIndex >= 0 || pendingPath.trim().length > 0)
    ) {
      const target = entries[Math.max(activeIndex, 0)];
      if (target) {
        event.preventDefault();
        navigateDirectory(target.path);
      }
      return;
    }
    if (event.key === "Enter") {
      if (pendingPath.trim().length > 0) {
        event.preventDefault();
        commitPending();
      } else if (browserOpen && activeIndex >= 0 && entries[activeIndex]) {
        event.preventDefault();
        addDirectory(entries[activeIndex].path);
      }
    }
  };

  return (
    <Field.Root>
      <Field.Label>{t("project.field.workspaces")}</Field.Label>
      <div className="ev-workspaces-field">
        {value.length > 0 && (
          <div className="ev-workspaces-list">
            {value.map((dir, index) => {
              const folderName = workspaceFolderName(dir);
              return (
                <div key={dir} className="ev-workspace-row">
                  <FolderIcon width={14} height={14} className="ev-workspace-row-icon" />
                  <div className="ev-workspace-row-main">
                    <div className="ev-workspace-row-title-line">
                      <span className="ev-workspace-row-name">{folderName || dir}</span>
                      {index === 0 && value.length > 1 && (
                        <span className="ev-workspace-primary-badge">
                          {t("project.workspace.primary")}
                        </span>
                      )}
                    </div>
                    <EvTooltip content={dir} side="top">
                      <span className="ev-mono ev-truncate ev-workspace-row-path">{dir}</span>
                    </EvTooltip>
                  </div>
                  <div className="ev-workspace-row-actions">
                    {index > 0 && (
                      <button
                        type="button"
                        className="ev-workspace-make-primary-btn"
                        disabled={disabled}
                        onClick={() => onChange(promotePrimaryWorkspace(value, dir))}
                      >
                        {t("project.workspace.makePrimary")}
                      </button>
                    )}
                    {value.length > minItems && (
                      <EvTooltip content={t("project.workspace.remove")} side="top">
                        <IconButton
                          type="button"
                          aria-label={t("project.workspace.remove")}
                          disabled={disabled}
                          onClick={() => handleRemove(dir)}
                        >
                          <CloseIcon width={14} height={14} />
                        </IconButton>
                      </EvTooltip>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="ev-workspaces-controls" ref={inputWrapRef}>
          <div className="ev-workspaces-input-wrap">
            <Input
              type="text"
              value={pendingPath}
              disabled={disabled}
              onFocus={() => setBrowserOpen(true)}
              onKeyDown={handleKeyDown}
              onValueChange={(next) => {
                setBrowserOpen(true);
                if (ABSOLUTE_OR_HOME_PATH.test(next.trim())) {
                  setBrowsePath(undefined);
                }
                onPendingPathChange(next);
                if (notice) setNotice(undefined);
              }}
              placeholder={t("project.workspace.addPathPlaceholder")}
            />
          </div>
          <Button
            type="button"
            hierarchy="secondary"
            density="compact"
            iconStart={<AddIcon width={15} height={15} />}
            disabled={disabled || pendingPath.trim().length === 0}
            onClick={commitPending}
          >
            {t("project.workspace.addPath")}
          </Button>
          <EvTooltip
            content={picking ? t("project.workspace.picking") : t("project.workspace.pick")}
            side="top"
          >
            <IconButton
              type="button"
              aria-label={t("project.workspace.pick")}
              disabled={disabled || picking}
              onClick={() => void handlePick()}
            >
              <FolderOpenIcon width={15} height={15} />
            </IconButton>
          </EvTooltip>
        </div>

        {browserOpen && (
          <DirectoryBrowser
            listing={listing}
            loading={loadingDirs}
            error={listError}
            selectedWorkspaces={value}
            activeIndex={activeIndex}
            disabled={disabled}
            onNavigate={navigateDirectory}
            onAddDirectory={addDirectory}
          />
        )}

        {notice && <p className="ev-inline-error">{notice}</p>}
      </div>
    </Field.Root>
  );
}
