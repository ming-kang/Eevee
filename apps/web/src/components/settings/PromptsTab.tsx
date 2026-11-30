import { AddIcon, DeleteIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, Heading, IconButton, Input, TextArea } from "@earendil-works/elanor-react";
import type { PromptTemplate } from "@eevee/protocol";
import { useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";

function normalizeTemplateName(raw: string): string {
  return raw.trim().replace(/^\/+/, "").replace(/\s+/g, "-");
}

export function PromptsTab() {
  const { t } = useI18n();
  const { settings, loading, error, refresh } = useEngineSettingsAndModels(true);
  const [instructions, setInstructions] = useState("");
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [savingInstructions, setSavingInstructions] = useState(false);

  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [draftName, setDraftName] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [savingTemplates, setSavingTemplates] = useState(false);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    if (!settings) return;
    if (!instructionsDirty) {
      setInstructions(settings.routerInstructions ?? "");
    }
    setTemplates([...(settings.promptTemplates ?? [])]);
  }, [settings, instructionsDirty]);

  const saveInstructions = async () => {
    setSavingInstructions(true);
    try {
      const next = instructions.trim();
      const updated = await api.patchSettings({
        routerInstructions: next.length > 0 ? instructions : null,
      });
      setCachedEngineSettings(updated);
      setInstructionsDirty(false);
      showToast(t("common.saved"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setSavingInstructions(false);
    }
  };

  const persistTemplates = async (next: PromptTemplate[]) => {
    setSavingTemplates(true);
    try {
      const updated = await api.patchSettings({
        promptTemplates: next.length > 0 ? next : null,
      });
      setCachedEngineSettings(updated);
      setTemplates([...(updated.promptTemplates ?? [])]);
      showToast(t("common.saved"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setSavingTemplates(false);
    }
  };

  const handleSaveTemplate = async () => {
    const name = normalizeTemplateName(draftName);
    const content = draftContent.trim();
    if (!name || !content) return;
    const next = [...templates];
    const entry: PromptTemplate = { name, content };
    if (editingIndex !== null && editingIndex >= 0 && editingIndex < next.length) {
      next[editingIndex] = entry;
    } else {
      const existingIdx = next.findIndex((item) => item.name.toLowerCase() === name.toLowerCase());
      if (existingIdx >= 0) {
        next[existingIdx] = entry;
      } else {
        next.push(entry);
      }
    }
    await persistTemplates(next);
    setDraftName("");
    setDraftContent("");
    setEditingIndex(null);
  };

  const handleDeleteTemplate = async (index: number) => {
    const next = templates.filter((_, i) => i !== index);
    if (editingIndex === index) {
      setEditingIndex(null);
      setDraftName("");
      setDraftContent("");
    }
    await persistTemplates(next);
  };

  if (loading && !settings) {
    return <div className="ev-empty-note">{t("common.loading")}</div>;
  }

  return (
    <div className="ev-settings-stack">
      {error && <div className="ev-error-banner">{error}</div>}

      <section className="ev-card">
        <div className="ev-card-head">
          <Heading level={3}>{t("prompts.instructions.title")}</Heading>
          <Button
            type="button"
            hierarchy="primary"
            density="compact"
            disabled={!instructionsDirty}
            pending={savingInstructions}
            onClick={() => void saveInstructions()}
          >
            {t("common.save")}
          </Button>
        </div>
        <Field.Root>
          <TextArea
            rows={6}
            value={instructions}
            onValueChange={(value) => {
              setInstructions(value);
              setInstructionsDirty(true);
            }}
            placeholder={t("prompts.instructions.placeholder")}
          />
        </Field.Root>
      </section>

      <section className="ev-card">
        <div className="ev-card-head">
          <Heading level={3}>{t("prompts.templates.title")}</Heading>
        </div>

        <div className="ev-form-stack">
          <div className="ev-prompt-template-form">
            <Field.Root>
              <Field.Label>{t("prompts.templates.name")}</Field.Label>
              <Input
                type="text"
                value={draftName}
                onValueChange={setDraftName}
                placeholder="review"
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>{t("prompts.templates.content")}</Field.Label>
              <TextArea
                rows={3}
                value={draftContent}
                onValueChange={setDraftContent}
                placeholder={t("prompts.templates.contentPlaceholder")}
              />
            </Field.Root>
            <div className="ev-row-actions">
              {editingIndex !== null && (
                <Button
                  type="button"
                  hierarchy="tertiary"
                  density="compact"
                  onClick={() => {
                    setEditingIndex(null);
                    setDraftName("");
                    setDraftContent("");
                  }}
                >
                  {t("common.cancel")}
                </Button>
              )}
              <Button
                type="button"
                hierarchy="primary"
                density="compact"
                disabled={!normalizeTemplateName(draftName) || !draftContent.trim()}
                pending={savingTemplates}
                onClick={() => void handleSaveTemplate()}
              >
                <AddIcon width={15} height={15} />
                {editingIndex !== null ? t("common.save") : t("prompts.templates.add")}
              </Button>
            </div>
          </div>

          {templates.length > 0 && (
            <div className="ev-prompt-template-list">
              {templates.map((tpl, idx) => (
                <div key={tpl.name} className="ev-prompt-template-row">
                  <button
                    type="button"
                    className="ev-prompt-template-main"
                    onClick={() => {
                      setEditingIndex(idx);
                      setDraftName(tpl.name);
                      setDraftContent(tpl.content);
                    }}
                  >
                    <span className="ev-mono ev-prompt-template-name">/{tpl.name}</span>
                    <span className="ev-truncate ev-prompt-template-preview">{tpl.content}</span>
                  </button>
                  <IconButton
                    aria-label={t("common.delete")}
                    disabled={savingTemplates}
                    onClick={() => void handleDeleteTemplate(idx)}
                  >
                    <DeleteIcon width={16} height={16} />
                  </IconButton>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
