import { EditIcon, VisibilityIcon } from "@earendil-works/elanor-icons-react";
import { IconButton, Section } from "@earendil-works/elanor-react";
import { estimateTokens, type ProjectSummary } from "@eevee/protocol";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatTokens } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
import { useSerialSaver } from "../../lib/useSerialSaver.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { Markdown } from "../Markdown.tsx";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";

type NotesMode = "edit" | "preview";

export function ProjectNotesTab({
  project,
  headerLead,
  onProjectUpdated,
}: {
  readonly project: ProjectSummary;
  readonly headerLead: ReactNode;
  readonly onProjectUpdated: (project: ProjectSummary) => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState(project.memory ?? "");
  const [notesMode, setNotesMode] = useState<NotesMode>("edit");
  const [error, setError] = useState<string | undefined>(undefined);
  const { run: runLoadMemory } = useAbortableAsync();

  const savedTextRef = useRef(project.memory ?? "");
  const textRef = useRef(project.memory ?? "");
  const dirtyRef = useRef(false);

  const saver = useSerialSaver<string, string>({
    resetKey: project.id,
    onUnmount: "flush",
    save: async (nextText) => {
      const res = await api.putProjectMemory(project.id, {
        memory: nextText.trim().length > 0 ? nextText : null,
      });
      return res.memory ?? "";
    },
    onSuccess: (persisted, _patch, meta) => {
      onProjectUpdated({
        ...project,
        ...(persisted ? { memory: persisted } : { memory: undefined }),
      });
      savedTextRef.current = persisted;
      if (meta.active && meta.mounted) {
        setError(undefined);
        if (!meta.hasPending) dirtyRef.current = false;
      }
    },
    onError: (err, _patch, meta) => {
      if (meta.active && meta.mounted) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  useEffect(() => {
    void runLoadMemory((signal) => api.getProjectMemory(project.id, signal))
      .then((res) => {
        if (!res || dirtyRef.current) return;
        const val = res.memory ?? "";
        savedTextRef.current = val;
        textRef.current = val;
        setText(val);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [project.id, runLoadMemory]);

  const flushNotes = useCallback(() => {
    if (textRef.current !== savedTextRef.current) {
      saver.enqueue(textRef.current);
    } else {
      void saver.flush();
    }
  }, [saver]);

  useShortcutLayer({
    id: `memory-save:${project.id}`,
    active: true,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        flushNotes();
        return true;
      }
      return false;
    },
  });

  const estimatedNotesTokens = useMemo(
    () => (text.trim().length > 0 ? estimateTokens(text) : 0),
    [text],
  );

  return (
    <>
      <header className="ev-stage-header">
        {headerLead}
        <div className="ev-stage-header-actions">
          <SyncStatusBadge status={saver.syncStatus} />
          <span className="ev-inline-muted ev-mono ev-num">
            {t("memory.notes.tokens", { count: formatTokens(estimatedNotesTokens) })}
          </span>
          <EvTooltip
            content={t(notesMode === "edit" ? "memory.notes.preview" : "memory.notes.edit")}
            side="bottom"
          >
            <IconButton
              aria-label={t(notesMode === "edit" ? "memory.notes.preview" : "memory.notes.edit")}
              onClick={() => {
                if (notesMode === "edit") flushNotes();
                setNotesMode((prev) => (prev === "edit" ? "preview" : "edit"));
              }}
            >
              {notesMode === "edit" ? (
                <VisibilityIcon width={16} height={16} />
              ) : (
                <EditIcon width={16} height={16} />
              )}
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      {error && (
        <div className="ev-page-banner">
          <div className="ev-error-banner" role="alert">
            {error}
          </div>
        </div>
      )}

      <Section.Root className="ev-note-surface">
        <Section.Content className="ev-note-content">
          {notesMode === "edit" ? (
            <textarea
              className="ev-note-editor"
              aria-label={t("memory.tab.notes")}
              value={text}
              onChange={(event) => {
                const next = event.target.value;
                textRef.current = next;
                setText(next);
                const changed = next !== savedTextRef.current;
                dirtyRef.current = changed;
                if (changed) saver.schedule(next, 800);
              }}
              onBlur={flushNotes}
              placeholder={t("memory.placeholder")}
            />
          ) : (
            <div className="ev-memory-notes-preview">
              {text.trim().length > 0 ? (
                <Markdown text={text} />
              ) : (
                <p className="ev-memory-empty-text">{t("memory.notes.emptyPreview")}</p>
              )}
            </div>
          )}
        </Section.Content>
      </Section.Root>
    </>
  );
}
