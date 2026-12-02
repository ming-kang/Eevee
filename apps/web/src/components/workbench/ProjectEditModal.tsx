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
import type { ProjectSummary, ToolsSettings, UpdateProjectRequest } from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { createSerialSaver, type SerialSaver, type SyncStatus } from "../../lib/auto-save.ts";
import { formatEnvText, parseEnvText } from "../../lib/env-vars.ts";
import { useI18n } from "../../lib/i18n.ts";
import { deepEqualJson } from "../../lib/object.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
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

const EMPTY_FIELDS: ProjectFields = {
  title: "",
  workspaces: [],
  pendingPath: "",
  envText: "",
  instructions: "",
  tools: undefined,
  inlineBudget: "",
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

function mergeProjectPatch(
  prev: UpdateProjectRequest,
  next: UpdateProjectRequest,
): UpdateProjectRequest {
  return { ...prev, ...next };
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
  const { t } = useI18n();
  const projectId = project?.id;
  const [activeTab, setActiveTab] = useState<EditProjectTab>("general");
  const [fields, setFields] = useState<ProjectFields>(EMPTY_FIELDS);
  const [inheritedTools, setInheritedTools] = useState<ToolsSettings | undefined>(undefined);
  const [globalStatus, setGlobalStatus] = useState<"loading" | "ready" | "error">("loading");
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [error, setError] = useState<string | undefined>(undefined);
  const [envError, setEnvError] = useState<string | undefined>(undefined);
  const { run: runLoadSettings, abort: abortLoadSettings } = useAbortableAsync();

  const savedProjectRef = useRef<ProjectSummary | undefined>(project);
  const initialProjectRef = useRef<ProjectSummary | undefined>(project);
  initialProjectRef.current = project;
  const mountedRef = useRef(true);
  const saverRef = useRef<SerialSaver<UpdateProjectRequest> | null>(null);
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;

  if (project && savedProjectRef.current?.id === project.id) {
    savedProjectRef.current = project;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const target = initialProjectRef.current;
    if (!target || !projectId) {
      abortLoadSettings();
      saverRef.current = null;
      return;
    }

    savedProjectRef.current = target;
    setActiveTab("general");
    setFields(fieldsFromProject(target));
    setInheritedTools(undefined);
    setGlobalStatus("loading");
    setSyncStatus("idle");
    setError(undefined);
    setEnvError(undefined);

    let stale = false;
    const saver = createSerialSaver<UpdateProjectRequest, ProjectSummary>({
      merge: mergeProjectPatch,
      save: async (patch) => {
        const res = await api.updateProject(projectId, patch);
        return res.project;
      },
      onSuccess: (updated) => {
        savedProjectRef.current = updated;
        onUpdatedRef.current(updated);
        if (!stale && mountedRef.current) {
          setError(undefined);
        }
      },
      onError: (err, failedPatch) => {
        if (stale || !mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        const latest = savedProjectRef.current;
        if (latest && failedPatch.workspaces !== undefined) {
          setFields((prev) => ({ ...prev, workspaces: [...latest.workspaces] }));
        }
      },
      onStatusChange: (next) => {
        if (!stale && mountedRef.current) {
          setSyncStatus(next);
        }
      },
    });
    saverRef.current = saver;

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

    return () => {
      stale = true;
      void saver.flush();
    };
  }, [projectId, runLoadSettings, abortLoadSettings, t]);

  const flushPending = useCallback(() => {
    void saverRef.current?.flush();
  }, []);

  const handleRequestClose = useCallback(() => {
    flushPending();
    onClose();
  }, [flushPending, onClose]);

  const handleTitleChange = (title: string) => {
    setFields((prev) => ({ ...prev, title }));
    const trimmed = title.trim();
    if (!trimmed) return;
    if (trimmed === savedProjectRef.current?.title) return;
    saverRef.current?.schedule({ title: trimmed }, 450);
  };

  const handleTitleBlur = () => {
    const trimmed = fields.title.trim();
    if (!trimmed) {
      const fallback = savedProjectRef.current?.title ?? "";
      setFields((prev) => ({ ...prev, title: fallback }));
      return;
    }
    if (trimmed !== savedProjectRef.current?.title) {
      saverRef.current?.enqueue({ title: trimmed });
    } else {
      flushPending();
    }
  };

  const handleWorkspacesChange = (workspaces: string[]) => {
    if (workspaces.length === 0) return;
    setFields((prev) => ({ ...prev, workspaces }));
    setError(undefined);
    saverRef.current?.enqueue({ workspaces });
  };

  const handleEnvChange = (envText: string) => {
    setFields((prev) => ({ ...prev, envText }));
    const parsed = parseEnvText(envText);
    if (parsed.error) {
      setEnvError(parsed.error);
      return;
    }
    setEnvError(undefined);
    const savedEnv = savedProjectRef.current?.env ?? {};
    if (deepEqualJson(parsed.env, savedEnv)) return;
    const nextEnv = Object.keys(parsed.env).length > 0 ? parsed.env : null;
    saverRef.current?.schedule({ env: nextEnv }, 850);
  };

  const handleEnvBlur = () => {
    const parsed = parseEnvText(fields.envText);
    if (parsed.error) {
      setEnvError(parsed.error);
      return;
    }
    setEnvError(undefined);
    const savedEnv = savedProjectRef.current?.env ?? {};
    if (!deepEqualJson(parsed.env, savedEnv)) {
      const nextEnv = Object.keys(parsed.env).length > 0 ? parsed.env : null;
      saverRef.current?.enqueue({ env: nextEnv });
    } else {
      flushPending();
    }
  };

  const handleInstructionsChange = (instructions: string) => {
    setFields((prev) => ({ ...prev, instructions }));
    const trimmed = instructions.trim();
    const savedTrimmed = (savedProjectRef.current?.instructions ?? "").trim();
    if (trimmed === savedTrimmed) return;
    saverRef.current?.schedule({ instructions: trimmed.length > 0 ? trimmed : null }, 600);
  };

  const handleInstructionsBlur = () => {
    const trimmed = fields.instructions.trim();
    const savedTrimmed = (savedProjectRef.current?.instructions ?? "").trim();
    if (trimmed !== savedTrimmed) {
      saverRef.current?.enqueue({ instructions: trimmed.length > 0 ? trimmed : null });
    } else {
      flushPending();
    }
  };

  const commitTools = (
    nextTools: ToolsSettings | undefined,
    nextInlineBudget: string,
    immediate: boolean,
  ) => {
    if (validateInlineBudgetInput(nextInlineBudget)) return;
    const resolved = resolveToolsSettings(nextTools, nextInlineBudget, "project");
    if (immediate) {
      saverRef.current?.enqueue({ tools: resolved ?? null });
    } else {
      saverRef.current?.schedule({ tools: resolved ?? null }, 500);
    }
  };

  const handleToolsChange = (tools: ToolsSettings | undefined) => {
    setFields((prev) => ({ ...prev, tools }));
    commitTools(tools, fields.inlineBudget, true);
  };

  const handleInlineBudgetChange = (inlineBudget: string) => {
    setFields((prev) => ({ ...prev, inlineBudget }));
    commitTools(fields.tools, inlineBudget, false);
  };

  const handleInlineBudgetBlur = () => {
    commitTools(fields.tools, fields.inlineBudget, true);
  };

  const hasToolOverrides = hasToolsOverrides(fields.tools) || fields.inlineBudget.trim().length > 0;
  const displayTitle = fields.title.trim() || project?.title || "";

  return (
    <Modal.Root open={project !== undefined} onOpenChange={(open) => !open && handleRequestClose()}>
      <Modal.Portal>
        <Modal.Backdrop />
        <Modal.Viewport>
          <Modal.Popup className="ev-project-edit-dialog">
            <div className="ev-project-edit-head">
              <div className="ev-project-edit-title-group">
                <Modal.Title className="ev-truncate">
                  {t("project.edit.title", { title: displayTitle })}
                </Modal.Title>
                <SyncStatusBadge status={syncStatus} />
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
                  <SegmentedControl.Item value="env">
                    {t("project.edit.tab.env")}
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="tools">
                    <span className="ev-tab-with-dot">
                      {t("project.edit.tab.tools")}
                      {hasToolOverrides && (
                        <span className="ev-tool-override-dot" aria-hidden="true" />
                      )}
                    </span>
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="skills">
                    {t("project.edit.tab.skills")}
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="mcp">
                    {t("project.edit.tab.mcp")}
                  </SegmentedControl.Item>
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
                        onValueChange={handleTitleChange}
                        onBlur={handleTitleBlur}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            handleTitleBlur();
                          }
                        }}
                      />
                    </Field.Root>

                    <WorkspacesField
                      value={fields.workspaces}
                      onChange={handleWorkspacesChange}
                      pendingPath={fields.pendingPath}
                      onPendingPathChange={(pendingPath) =>
                        setFields((prev) => ({ ...prev, pendingPath }))
                      }
                      minItems={1}
                    />
                  </div>

                  {project && (
                    <div className="ev-danger-zone">
                      <span className="ev-danger-zone-label">{t("sidebar.deleteProject")}</span>
                      <Button
                        type="button"
                        hierarchy="secondary"
                        semantic="negative"
                        density="compact"
                        iconStart={<DeleteIcon width={15} height={15} />}
                        onClick={() => onRequestDelete(savedProjectRef.current ?? project)}
                      >
                        {t("project.delete.confirm")}
                      </Button>
                    </div>
                  )}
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
                      onValueChange={handleEnvChange}
                      onBlur={handleEnvBlur}
                      placeholder={"NODE_ENV=development\nAPI_BASE=http://localhost:3000"}
                    />
                    {envError && <p className="ev-inline-error">{envError}</p>}
                  </Field.Root>

                  <Field.Root>
                    <Field.Label>{t("prompts.instructions.title")}</Field.Label>
                    <TextArea
                      rows={5}
                      value={fields.instructions}
                      onValueChange={handleInstructionsChange}
                      onBlur={handleInstructionsBlur}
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
                    onChange={handleToolsChange}
                    inheritedTools={inheritedTools}
                    inlineBudget={fields.inlineBudget}
                    onInlineBudgetChange={handleInlineBudgetChange}
                    onInlineBudgetBlur={handleInlineBudgetBlur}
                    disabled={globalStatus !== "ready"}
                  />
                </div>
              )}

              {project && activeTab === "skills" && <SkillsTab projectId={project.id} compact />}
              {project && activeTab === "mcp" && <McpTab projectId={project.id} compact />}
            </Modal.Body>
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}
