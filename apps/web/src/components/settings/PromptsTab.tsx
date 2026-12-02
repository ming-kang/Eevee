import { Field, PageHeader, Section, TextArea } from "@earendil-works/elanor-react";
import type { EngineSettings } from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { createSerialSaver, type SerialSaver, type SyncStatus } from "../../lib/auto-save.ts";
import { useI18n } from "../../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";

export function PromptsTab() {
  const { t } = useI18n();
  const { settings, loading, error: loadError, refresh } = useEngineSettingsAndModels(true);
  const [instructions, setInstructions] = useState("");
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [saveError, setSaveError] = useState<string | undefined>(undefined);

  const savedRef = useRef("");
  const currentRef = useRef("");
  const dirtyRef = useRef(false);
  const mountedRef = useRef(true);
  const saverRef = useRef<SerialSaver<string> | null>(null);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    mountedRef.current = true;
    const saver = createSerialSaver<string, EngineSettings>({
      merge: (_prev, next) => next,
      save: (nextText) => {
        const trimmed = nextText.trim();
        return api.patchSettings({ routerInstructions: trimmed.length > 0 ? nextText : null });
      },
      onSuccess: (updated) => {
        setCachedEngineSettings(updated);
        savedRef.current = updated.routerInstructions ?? "";
        if (!mountedRef.current) return;
        setSaveError(undefined);
        if (!saver.hasPending()) dirtyRef.current = false;
      },
      onError: (err) => {
        if (!mountedRef.current) return;
        setSaveError(err instanceof Error ? err.message : String(err));
      },
      onStatusChange: (next) => {
        if (mountedRef.current) setSyncStatus(next);
      },
    });
    saverRef.current = saver;

    return () => {
      mountedRef.current = false;
      void saver.flush();
    };
  }, []);

  useEffect(() => {
    if (!settings || dirtyRef.current) return;
    const initial = settings.routerInstructions ?? "";
    savedRef.current = initial;
    currentRef.current = initial;
    setInstructions(initial);
  }, [settings]);

  const flushNow = useCallback(() => {
    if (currentRef.current.trim() !== savedRef.current.trim()) {
      saverRef.current?.enqueue(currentRef.current);
    } else {
      void saverRef.current?.flush();
    }
  }, []);

  useShortcutLayer({
    id: "prompts-tab-save",
    active: true,
    priority: SHORTCUT_PRIORITY.OVERLAY,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        flushNow();
        return true;
      }
      return false;
    },
  });

  if (loading && !settings) {
    return <div className="ev-empty-note">{t("common.loading")}</div>;
  }

  const error = saveError ?? loadError;

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      {error && <div className="ev-error-banner">{error}</div>}

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("prompts.instructions.title")}
            </PageHeader.Title>
            <PageHeader.Actions>
              <SyncStatusBadge status={syncStatus} />
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>
        <div className="ev-settings-body">
          <Field.Root>
            <TextArea
              rows={8}
              value={instructions}
              onValueChange={(value) => {
                currentRef.current = value;
                setInstructions(value);
                const changed = value.trim() !== savedRef.current.trim();
                dirtyRef.current = changed;
                if (changed) saverRef.current?.schedule(value, 600);
              }}
              onBlur={flushNow}
              placeholder={t("prompts.instructions.placeholder")}
            />
          </Field.Root>
        </div>
      </Section.Root>
    </div>
  );
}
