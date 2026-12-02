import { CloseIcon, DeleteIcon } from "@earendil-works/elanor-icons-react";
import {
  Button,
  Field,
  IconButton,
  Input,
  Modal,
  SegmentedControl,
  TextArea,
} from "@earendil-works/elanor-react";
import {
  deepEqualJson,
  type ProjectSummary,
  type ToolsSettings,
  type UpdateProjectRequest,
} from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import {
  type EnvTextError,
  formatEnvText,
  formatEnvTextError,
  parseEnvText,
} from "../../lib/env-vars.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
import { useSerialSaver } from "../../lib/useSerialSaver.ts";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";
import { McpTab } from "../settings/McpTab.tsx";
import { SkillsTab } from "../settings/SkillsTab.tsx";
import {
  hasToolsOverrides,
  resolveToolsSettings,
  ToolsSettingsEditor,
} from "../settings/ToolsSettingsEditor.tsx";
import { validateInlineBudgetInput } from "../settings/tools-settings.ts";
import { WorkspacesField } from "../WorkspacesField.tsx";

type EditProjectTab = "general" | "env" | "tools" | "skills" | "mcp";

type ProjectFields = {
  readonly title: string;
  readonly workspaces: readonly string[];
  readonly pendingPath: string;
  readonly envText: string;
  readonly instructions: string;
  readonly tools: ToolsSettings | undefined;
  readonly inlineBudget: string;
};

function fieldsFromProject(project: ProjectSummary): ProjectFields {
  return {
    title: project.title,
    workspaces: [...project.workspaces],
    pendingPath: "",
    envText: formatEnvText(project.env),
    instructions: project.instructions ?? "",
    tools: project.tools,
    inlineBudget: String(project.tools?.codemode?.inlineBudget ?? ""),
  };
}

function ProjectEditContent({
  project,
  onClose,
  onUpdated,
  onRequestDelete,
}: {
  readonly project: ProjectSummary;
  readonly onClose: () => void;
  readonly onUpdated: (updated: ProjectSummary) => void;
  readonly onRequestDelete: (target: ProjectSummary) => void;
}) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<EditProjectTab>("general");
  const [fields, setFields] = useState<ProjectFields>(() => fieldsFromProject(project));
  const [inheritedTools, setInheritedTools] = useState<ToolsSettings | undefined>(undefined);
  const [globalStatus, setGlobalStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | undefined>(undefined);
  const [envError, setEnvError] = useState<EnvTextError | undefined>(undefined);
  const { run: runLoadSettings } = useAbortableAsync();

  const savedProjectRef = useRef(project);
  savedProjectRef.current = project;

  const saver = useSerialSaver<UpdateProjectRequest, ProjectSummary>({
    resetKey: project.id,
    onUnmount: "flush",
    merge: (prev, next) => ({ ...prev, ...next }),
    save: async (patch) => (await api.updateProject(project.id, patch)).project,
    onSuccess: (updated, _patch, meta) => {
      savedProjectRef.current = updated;
      onUpdated(updated);
      if (meta.active && meta.mounted) setError(undefined);
    },
    onError: (err, failedPatch, meta) => {
      if (!meta.active || !meta.mounted) return;
      setError(err instanceof Error ? err.message : String(err));
      if (failedPatch.workspaces !== undefined) {
        setFields((prev) => ({ ...prev, workspaces: [...savedProjectRef.current.workspaces] }));
      }
    },
  });

  useEffect(() => {
    void runLoadSettings((signal) => api.getSettings(signal))
      .then((settings) => {
        if (!settings) return;
        setInheritedTools(settings.tools);
        setGlobalStatus("ready");
      })
      .catch((err: unknown) => {
        setGlobalStatus("error");
        setError(
          t("project.edit.globalLoadError", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
  }, [runLoadSettings, t]);

  const flushPending = useCallback(() => {
    void saver.flush();
  }, [saver]);

  const handleRequestClose = useCallback(() => {
    flushPending();
    onClose();
  }, [flushPending, onClose]);

  const commitPatch = useCallback(
    (patch: UpdateProjectRequest | undefined, delayMs: number) => {
      if (!patch) {
        if (delayMs === 0) flushPending();
        return;
      }
      if (delayMs === 0) saver.enqueue(patch);
      else saver.schedule(patch, delayMs);
    },
    [flushPending, saver],
  );

  const commitTitle = (title: string, delayMs: number) => {
    const trimmed = title.trim();
    if (!trimmed) {
      if (delayMs === 0) setFields((prev) => ({ ...prev, title: savedProjectRef.current.title }));
      return;
    }
    commitPatch(
      trimmed !== savedProjectRef.current.title ? { title: trimmed } : undefined,
      delayMs,
    );
  };

  const commitEnv = (envText: string, delayMs: number) => {
    const parsed = parseEnvText(envText);
    if (parsed.error) {
      setEnvError(parsed.error);
      return;
    }
    setEnvError(undefined);
    const changed = !deepEqualJson(parsed.env, savedProjectRef.current.env ?? {});
    const nextEnv = Object.keys(parsed.env).length > 0 ? parsed.env : null;
    commitPatch(changed ? { env: nextEnv } : undefined, delayMs);
  };

  const commitInstructions = (instructions: string, delayMs: number) => {
    const trimmed = instructions.trim();
    const saved = (savedProjectRef.current.instructions ?? "").trim();
    commitPatch(
      trimmed !== saved ? { instructions: trimmed.length > 0 ? trimmed : null } : undefined,
      delayMs,
    );
  };

  const commitTools = (
    nextTools: ToolsSettings | undefined,
    nextInlineBudget: string,
    delayMs: number,
  ) => {
    if (validateInlineBudgetInput(nextInlineBudget)) return;
    const resolved = resolveToolsSettings(nextTools, nextInlineBudget, "project");
    commitPatch({ tools: resolved ?? null }, delayMs);
  };

  const hasToolOverrides = hasToolsOverrides(fields.tools) || fields.inlineBudget.trim().length > 0;
  const displayTitle = fields.title.trim() || project.title;

  return (
    <>
      <div className="ev-project-edit-head">
        <div className="ev-project-edit-title-group">
          <Modal.Title className="ev-truncate">
            {t("project.edit.title", { title: displayTitle })}
          </Modal.Title>
          <SyncStatusBadge status={saver.syncStatus} />
        </div>

        <div className="ev-project-edit-head-controls">
          <SegmentedControl.Root
            density="compact"
            value={[activeTab]}
            onValueChange={(vals) => {
              const next = vals[0];
              if (
                next === "general" ||
                next === "env" ||
                next === "tools" ||
                next === "skills" ||
                next === "mcp"
              ) {
                flushPending();
                setActiveTab(next);
              }
            }}
          >
            <SegmentedControl.Item value="general">
              {t("project.edit.tab.general")}
            </SegmentedControl.Item>
            <SegmentedControl.Item value="env">{t("project.edit.tab.env")}</SegmentedControl.Item>
            <SegmentedControl.Item value="tools">
              <span className="ev-tab-with-dot">
                {t("project.edit.tab.tools")}
                {hasToolOverrides && <span className="ev-tool-override-dot" aria-hidden="true" />}
              </span>
            </SegmentedControl.Item>
            <SegmentedControl.Item value="skills">
              {t("project.edit.tab.skills")}
            </SegmentedControl.Item>
            <SegmentedControl.Item value="mcp">{t("project.edit.tab.mcp")}</SegmentedControl.Item>
          </SegmentedControl.Root>

          <IconButton aria-label={t("common.close")} onClick={handleRequestClose}>
            <CloseIcon width={17} height={17} />
          </IconButton>
        </div>
      </div>

      <Modal.Body className="ev-project-edit-body">
        {error && <div className="ev-error-banner">{error}</div>}

        {activeTab === "general" && (
          <div className="ev-project-edit-sections">
            <div className="ev-form-stack">
              <Field.Root>
                <Field.Label>{t("project.field.name")}</Field.Label>
                <Input
                  type="text"
                  value={fields.title}
                  onValueChange={(title) => {
                    setFields((prev) => ({ ...prev, title }));
                    commitTitle(title, 450);
                  }}
                  onBlur={() => commitTitle(fields.title, 0)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitTitle(fields.title, 0);
                    }
                  }}
                />
              </Field.Root>

              <WorkspacesField
                value={fields.workspaces}
                onChange={(workspaces) => {
                  if (workspaces.length === 0) return;
                  setFields((prev) => ({ ...prev, workspaces }));
                  setError(undefined);
                  commitPatch({ workspaces }, 0);
                }}
                pendingPath={fields.pendingPath}
                onPendingPathChange={(pendingPath) =>
                  setFields((prev) => ({ ...prev, pendingPath }))
                }
                minItems={1}
              />
            </div>

            <div className="ev-danger-zone">
              <span className="ev-danger-zone-label">{t("sidebar.deleteProject")}</span>
              <Button
                type="button"
                hierarchy="secondary"
                semantic="negative"
                density="compact"
                iconStart={<DeleteIcon width={15} height={15} />}
                onClick={() => onRequestDelete(savedProjectRef.current)}
              >
                {t("project.delete.confirm")}
              </Button>
            </div>
          </div>
        )}

        {activeTab === "env" && (
          <div className="ev-form-stack">
            <Field.Root>
              <Field.Label>{t("project.field.env")}</Field.Label>
              <TextArea
                rows={6}
                className="ev-mono"
                aria-invalid={envError ? true : undefined}
                value={fields.envText}
                onValueChange={(envText) => {
                  setFields((prev) => ({ ...prev, envText }));
                  commitEnv(envText, 850);
                }}
                onBlur={() => commitEnv(fields.envText, 0)}
                placeholder={"NODE_ENV=development\nAPI_BASE=http://localhost:3000"}
              />
              {envError && <p className="ev-inline-error">{formatEnvTextError(envError, t)}</p>}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("prompts.instructions.title")}</Field.Label>
              <TextArea
                rows={5}
                value={fields.instructions}
                onValueChange={(instructions) => {
                  setFields((prev) => ({ ...prev, instructions }));
                  commitInstructions(instructions, 600);
                }}
                onBlur={() => commitInstructions(fields.instructions, 0)}
                placeholder={t("project.field.instructionsPlaceholder")}
              />
            </Field.Root>
          </div>
        )}

        {activeTab === "tools" && (
          <div className="ev-form-stack">
            {globalStatus !== "ready" && (
              <div className="ev-inline-hint">
                {globalStatus === "loading"
                  ? t("project.edit.loadingGlobal")
                  : t("project.edit.globalUnavailable")}
              </div>
            )}
            <ToolsSettingsEditor
              variant="project"
              value={fields.tools}
              onChange={(tools) => {
                setFields((prev) => ({ ...prev, tools }));
                commitTools(tools, fields.inlineBudget, 0);
              }}
              inheritedTools={inheritedTools}
              inlineBudget={fields.inlineBudget}
              onInlineBudgetChange={(inlineBudget) => {
                setFields((prev) => ({ ...prev, inlineBudget }));
                commitTools(fields.tools, inlineBudget, 500);
              }}
              onInlineBudgetBlur={() => commitTools(fields.tools, fields.inlineBudget, 0)}
              disabled={globalStatus !== "ready"}
            />
          </div>
        )}

        {activeTab === "skills" && <SkillsTab projectId={project.id} compact />}
        {activeTab === "mcp" && <McpTab projectId={project.id} compact />}
      </Modal.Body>
    </>
  );
}

export function ProjectEditModal({
  project,
  onClose,
  onUpdated,
  onRequestDelete,
}: {
  readonly project: ProjectSummary | undefined;
  readonly onClose: () => void;
  readonly onUpdated: (updated: ProjectSummary) => void;
  readonly onRequestDelete: (target: ProjectSummary) => void;
}) {
  return (
    <Modal.Root open={project !== undefined} onOpenChange={(open) => !open && onClose()}>
      <Modal.Portal>
        <Modal.Backdrop />
        <Modal.Viewport>
          <Modal.Popup className="ev-project-edit-dialog">
            {project && (
              <ProjectEditContent
                key={project.id}
                project={project}
                onClose={onClose}
                onUpdated={onUpdated}
                onRequestDelete={onRequestDelete}
              />
            )}
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}
