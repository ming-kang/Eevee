import type { WorkspaceFile } from "@eevee/protocol";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Fragment } from "react";
import { useI18n } from "./i18n.tsx";
import type { WorkspaceChange } from "./workspace-changes.ts";

export type OpenChange = (file: WorkspaceFile, from?: string) => void;

export function DocumentChangeSteps({
  file,
  changes,
  open,
}: {
  file: WorkspaceFile;
  changes: readonly WorkspaceChange[];
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const position = changes.findIndex(
    (change) => change.file.workspace === file.workspace && change.file.path === file.path,
  );
  if (position < 0 || changes.length < 2) return null;
  const steps = [
    ["Previous changed file", ChevronLeft, changes[position - 1]],
    ["Next changed file", ChevronRight, changes[position + 1]],
  ] as const;
  return (
    <div className="change-steps">
      {steps.map(([label, Icon, target], index) => (
        <Fragment key={label}>
          {index > 0 && (
            <span>
              {position + 1} / {changes.length}
            </span>
          )}
          <button
            type="button"
            className="icon"
            aria-label={t(label)}
            title={target ? `${t(label)} · ${target.file.name}` : t(label)}
            disabled={!target}
            onClick={() => target && open(target.file)}
          >
            <Icon />
          </button>
        </Fragment>
      ))}
    </div>
  );
}
