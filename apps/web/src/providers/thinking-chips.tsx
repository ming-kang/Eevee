import { THINKING_LEVELS, type ThinkingLevelConfig } from "@eevee/protocol";
import { useId, useState } from "react";
import { useI18n } from "../i18n.tsx";

type Level = keyof ThinkingLevelConfig;

function chipState(rule: ThinkingLevelConfig[Level]): "off" | "on" | "set" | "inherited" {
  if (!rule.enabled) return "off";
  if (rule.mappedTo) return rule.inherited ? "inherited" : "set";
  return "on";
}

export function ThinkingLevelChips({
  value,
  change,
  disabled,
}: {
  value: ThinkingLevelConfig;
  change: (value: ThinkingLevelConfig) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const uid = useId();
  const [selected, setSelected] = useState<Level>();
  const rule = selected ? value[selected] : undefined;

  function update(level: Level, next: ThinkingLevelConfig[Level]) {
    change({ ...value, [level]: next });
  }

  return (
    <div className="thinking-chips-wrap">
      <fieldset className="thinking-chips" disabled={disabled}>
        <legend className="sr-only">{t("Thinking levels")}</legend>
        {THINKING_LEVELS.map((level) => {
          const current = value[level];
          const state = chipState(current);
          const title = !current.enabled
            ? t("Not in the thinking selector; click to enable {level}", { level })
            : current.mappedTo
              ? current.inherited
                ? t("Inherits {effort}", { effort: current.mappedTo })
                : t("Maps to {effort}", { effort: current.mappedTo })
              : t("Enabled");
          return (
            <button
              key={level}
              type="button"
              className="thinking-chip"
              data-state={state}
              aria-pressed={selected === level}
              title={title}
              disabled={disabled}
              onClick={() => {
                if (selected === level) {
                  setSelected(undefined);
                  return;
                }
                setSelected(level);
                if (!current.enabled)
                  update(level, { ...current, enabled: true, inherited: false });
              }}
            >
              <span className="thinking-chip-level">{level}</span>
              {current.mappedTo && <span className="thinking-effort">▸{current.mappedTo}</span>}
            </button>
          );
        })}
      </fieldset>
      <fieldset className="thinking-edit-wrap" disabled={disabled}>
        {selected && rule && (
          <div className="thinking-edit">
            <span className="font-mono">{selected}</span>
            <fieldset className="thinking-segment">
              <legend className="sr-only">{t("{level} behavior", { level: selected })}</legend>
              {(["disabled", "enabled"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={rule.enabled === (option === "enabled") || undefined}
                  onClick={() =>
                    update(selected, { ...rule, enabled: option === "enabled", inherited: false })
                  }
                >
                  {t(option === "enabled" ? "Enabled" : "Disabled")}
                </button>
              ))}
            </fieldset>
            {rule.enabled && (
              <input
                name={`thinkingMap-${selected}`}
                value={rule.mappedTo ?? ""}
                aria-label={t("Map {level} to", { level: selected })}
                placeholder={rule.mappedTo ?? selected}
                list={`${uid}-efforts`}
                onChange={(event) =>
                  update(selected, {
                    ...rule,
                    enabled: true,
                    inherited: false,
                    mappedTo: event.target.value || undefined,
                  })
                }
              />
            )}
            <datalist id={`${uid}-efforts`}>
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level} />
              ))}
            </datalist>
          </div>
        )}
      </fieldset>
      {disabled && (
        <p className="text-xs text-muted">{t("Enable reasoning to configure thinking levels.")}</p>
      )}
    </div>
  );
}
