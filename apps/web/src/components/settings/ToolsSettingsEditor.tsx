import { CheckIcon } from "@earendil-works/elanor-icons-react";
import { Button } from "@earendil-works/elanor-react";
import {
  ROUTER_TOGGLEABLE_TOOLS,
  type ToolsSettings,
  WORKER_TOGGLEABLE_TOOLS,
} from "@eevee/protocol";
import { type LocaleKey, useI18n } from "../../lib/i18n.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import {
  cleanToolsSettings,
  defaultToolEnabled,
  hasToolsOverrides,
  type ToolRole,
  type ToolsEditorVariant,
} from "./tools-settings.ts";

export { hasToolsOverrides };

type ToolsSettingsEditorProps = {
  readonly variant: ToolsEditorVariant;
  readonly value: ToolsSettings | undefined;
  readonly onChange: (value: ToolsSettings | undefined) => void;
  readonly inheritedTools?: ToolsSettings | undefined;
  readonly disabled?: boolean;
};

const TOOL_DESC_KEYS: Readonly<Record<string, LocaleKey>> = {
  read: "tools.desc.read",
  write: "tools.desc.write",
  edit: "tools.desc.edit",
  bash: "tools.desc.bash",
  powershell: "tools.desc.powershell",
  tasks: "tools.desc.tasks",
  ls: "tools.desc.ls",
  find: "tools.desc.find",
  grep: "tools.desc.grep",
};

function ToolGrid({
  toolRole,
  label,
  tools,
  variant,
  value,
  inheritedTools,
  disabled,
  onToggle,
}: {
  readonly toolRole: ToolRole;
  readonly label: string;
  readonly tools: readonly string[];
  readonly variant: ToolsEditorVariant;
  readonly value: ToolsSettings | undefined;
  readonly inheritedTools: ToolsSettings | undefined;
  readonly disabled: boolean;
  readonly onToggle: (role: ToolRole, name: string) => void;
}) {
  const { t: translate } = useI18n();
  const states = tools.map((name) => {
    const ownValue = value?.[toolRole]?.[name];
    const inheritedValue = inheritedTools?.[toolRole]?.[name];
    const enabled = ownValue ?? inheritedValue ?? defaultToolEnabled(toolRole, name);
    const overridden = variant === "project" && ownValue !== undefined;
    return { name, enabled, overridden };
  });
  const enabledCount = states.filter((item) => item.enabled).length;

  return (
    <fieldset className="ev-tool-group" aria-label={label}>
      <div className="ev-tool-group-head">
        <span className="ev-tool-group-title">{label}</span>
        <span className="ev-tool-group-count ev-num">
          {enabledCount} / {tools.length}
        </span>
      </div>
      <div className="ev-tool-grid">
        {states.map(({ name, enabled, overridden }) => {
          const state = translate(enabled ? "common.enabled" : "common.disabled");
          const baseTitle = overridden
            ? translate("tools.chipOverriddenTitle", { name, state })
            : variant === "project"
              ? translate("tools.chipInheritedTitle", { name, state })
              : translate("tools.chipGlobalTitle", { name, state });
          const descKey = TOOL_DESC_KEYS[name];
          const tooltip = descKey ? `${baseTitle} · ${translate(descKey)}` : baseTitle;
          return (
            <EvTooltip key={name} content={tooltip} side="top">
              <button
                type="button"
                className="ev-tool-chip"
                data-active={enabled}
                data-overridden={overridden}
                aria-pressed={enabled}
                aria-label={baseTitle}
                disabled={disabled}
                onClick={() => onToggle(toolRole, name)}
              >
                <span className="ev-tool-chip-indicator" aria-hidden="true">
                  {enabled && <CheckIcon width={10} height={10} />}
                </span>
                <span className="ev-tool-chip-name">{name}</span>
                {overridden && <span className="ev-tool-override-dot" aria-hidden="true" />}
              </button>
            </EvTooltip>
          );
        })}
      </div>
    </fieldset>
  );
}

export function ToolsSettingsEditor({
  variant,
  value,
  onChange,
  inheritedTools,
  disabled = false,
}: ToolsSettingsEditorProps) {
  const { t: translate } = useI18n();
  const project = variant === "project";
  const globalTools = inheritedTools ?? {};
  const hasOverrides = hasToolsOverrides(value);

  const toggleTool = (role: ToolRole, name: string) => {
    const overrides = { ...value?.[role] };
    const enabled = overrides[name] ?? globalTools[role]?.[name] ?? defaultToolEnabled(role, name);
    const nextEnabled = !enabled;
    if (!project && nextEnabled === defaultToolEnabled(role, name)) delete overrides[name];
    else overrides[name] = nextEnabled;
    onChange(cleanToolsSettings({ ...value, [role]: overrides }, !project));
  };

  return (
    <div className="ev-tools-editor">
      <ToolGrid
        toolRole="router"
        label={translate("tools.routerBuiltIn")}
        tools={ROUTER_TOGGLEABLE_TOOLS}
        variant={variant}
        value={value}
        inheritedTools={globalTools}
        disabled={disabled}
        onToggle={toggleTool}
      />
      <ToolGrid
        toolRole="worker"
        label={translate("tools.workerBuiltIn")}
        tools={WORKER_TOGGLEABLE_TOOLS}
        variant={variant}
        value={value}
        inheritedTools={globalTools}
        disabled={disabled}
        onToggle={toggleTool}
      />

      {hasOverrides && (
        <div className="ev-tools-editor-footer">
          <Button
            type="button"
            hierarchy="tertiary"
            density="compact"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            {translate("tools.resetToGlobal")}
          </Button>
        </div>
      )}
    </div>
  );
}
