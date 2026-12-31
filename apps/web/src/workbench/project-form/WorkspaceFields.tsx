import { ArrowUp, FolderOpen, Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { DirectoryPicker } from "../../path-picker/PathPicker.tsx";
import { Button, IconButton } from "../../ui/index.ts";
import { broadDirectory, type WorkspaceRow, workspaceEdits } from "./fields.ts";
import "./fields.css";

export function WorkspaceFields({
  rows,
  onChange,
  disabled,
}: {
  rows: readonly WorkspaceRow[];
  onChange: (rows: WorkspaceRow[]) => void;
  disabled?: boolean;
}) {
  const locale = useLocale();
  const group = useId();
  const [browsing, setBrowsing] = useState<number>();
  const { issues } = workspaceEdits(rows, locale);
  function edit(row: WorkspaceRow) {
    onChange(rows.map((item) => (item.id === row.id ? row : item)));
  }
  function update(row: WorkspaceRow, value: string) {
    edit({ ...row, value, choice: undefined });
  }
  return (
    <fieldset className="wb-fields" disabled={disabled}>
      <legend>
        {pickLabel(locale, "外部工作区目录（可选）", "External workspace folders (optional)")}
      </legend>
      {rows.map((row, index) => {
        const { id, value, original } = row;
        const problem = original || value ? issues[id] : undefined;
        const path = value.trim();
        return (
          <div key={id}>
            <div className="wb-fields-row">
              <input
                value={value}
                aria-label={pickLabel(locale, `目录 ${index + 1}`, `Directory ${index + 1}`)}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={!!problem || undefined}
                aria-describedby={problem ? `${group}-${id}` : undefined}
                placeholder={pickLabel(locale, "绝对路径", "Absolute path")}
                onChange={(event) => update(row, event.target.value)}
              />
              <IconButton
                size="sm"
                aria-label={pickLabel(
                  locale,
                  `浏览目录 ${index + 1}`,
                  `Browse directory ${index + 1}`,
                )}
                onClick={() => setBrowsing(id)}
              >
                <FolderOpen size={15} />
              </IconButton>
              {browsing === id && !disabled && (
                <DirectoryPicker
                  initialPath={path}
                  onClose={() => setBrowsing(undefined)}
                  onSelect={(value) => {
                    update(row, value);
                    setBrowsing(undefined);
                  }}
                />
              )}
              {index > 0 && (
                <IconButton
                  size="sm"
                  aria-label={pickLabel(
                    locale,
                    `上移目录 ${index + 1}`,
                    `Move directory ${index + 1} up`,
                  )}
                  onClick={() => onChange(rows.toSpliced(index, 1).toSpliced(index - 1, 0, row))}
                >
                  <ArrowUp size={15} />
                </IconButton>
              )}
              <IconButton
                size="sm"
                aria-label={pickLabel(
                  locale,
                  `移除目录 ${index + 1}`,
                  `Remove directory ${index + 1}`,
                )}
                onClick={() => onChange(rows.filter((item) => item.id !== id))}
              >
                <X size={15} />
              </IconButton>
            </div>
            {problem && (
              <div className="wb-field-error" id={`${group}-${id}`}>
                {problem}
              </div>
            )}
            {original && path && original.path !== path && (
              <fieldset className="wb-field-options">
                <legend>
                  {pickLabel(locale, "原目录：", "Previous folder: ")}
                  {original.path}
                </legend>
                {(["move", "replace"] as const).map((choice) => (
                  <label key={choice}>
                    <input
                      type="radio"
                      name={`${group}-choice-${id}`}
                      checked={row.choice === choice}
                      onChange={() => edit({ ...row, choice })}
                    />
                    {choice === "move"
                      ? pickLabel(
                          locale,
                          "迁移 · 同一工作区，保留链接和讨论",
                          "Move this workspace and keep links and discussions",
                        )
                      : pickLabel(
                          locale,
                          "替换 · 不沿用原工作区的链接和讨论",
                          "Replace with a different workspace without previous links or discussions",
                        )}
                  </label>
                ))}
              </fieldset>
            )}
            {broadDirectory(path) && (
              <div className="wb-field-note">
                {pickLabel(
                  locale,
                  "此目录范围很大。建议只选择需要访问的项目文件夹。",
                  "This directory is broad. Choose only the project folder you want to share.",
                )}
              </div>
            )}
          </div>
        );
      })}
      {!rows.length && (
        <p className="wb-field-note">
          {pickLabel(
            locale,
            "项目自带文件目录，也可以添加外部目录。",
            "External folders are optional. The project's own files folder is always available.",
          )}
        </p>
      )}
      <Button
        size="sm"
        onClick={() =>
          onChange([...rows, { id: Math.max(-1, ...rows.map((row) => row.id)) + 1, value: "" }])
        }
      >
        <Plus size={14} />
        {pickLabel(locale, "添加目录", "Add directory")}
      </Button>
    </fieldset>
  );
}
