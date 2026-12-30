import { useLocale } from "../i18n.ts";
import type { ToolStep } from "../surfaces/chat/timeline.ts";
import { ToolLine } from "../ui/ToolLine.tsx";
import {
  CODE_MODE_PREVIEW_LIMIT,
  codeModeModel,
  previewPlan,
  previewRowsClickable,
} from "./codemode-model.ts";
import { childToolLineState, codeModeTarget } from "./codemode-summary.ts";
import { useInspectorLabels } from "./labels.ts";
import "./tool-inspector.css";

export type CodeModePreviewProps = {
  step: ToolStep;
  onInspect: (childId?: string) => void;
};

export function CodeModePreview({ step, onInspect }: CodeModePreviewProps) {
  const locale = useLocale();
  const t = useInspectorLabels();
  const model = codeModeModel(step);
  const plan = previewPlan(model, CODE_MODE_PREVIEW_LIMIT);
  const clickable = previewRowsClickable(model);

  return (
    <div className="cm-preview" data-codemode-preview="">
      {!model.childrenKnown ? (
        <p className="cm-preview-note">{t.childrenNotRecorded}</p>
      ) : model.totalCount === 0 ? (
        <p className="cm-preview-note">{t.zeroChildren}</p>
      ) : (
        <ul className="cm-preview-list">
          {plan.visible.map((child) => (
            <li key={child.childId}>
              <ToolLine
                state={childToolLineState(child.status)}
                type={child.type}
                content={codeModeTarget(child, locale)}
                {...(clickable ? { onClick: () => onInspect(child.childId) } : {})}
                mono
              />
            </li>
          ))}
        </ul>
      )}
      <div className="cm-preview-actions">
        {clickable && plan.hiddenIssuesCount > 0 && plan.firstHiddenIssueId !== undefined ? (
          <button
            type="button"
            className="cm-preview-link cm-preview-locate"
            aria-label={t.locateHiddenIssueLabel(plan.hiddenIssuesCount)}
            onClick={() => onInspect(plan.firstHiddenIssueId)}
          >
            {t.locateIssue}
          </button>
        ) : null}
        <button type="button" className="cm-preview-link" onClick={() => onInspect()}>
          {model.childrenKnown && model.totalCount > CODE_MODE_PREVIEW_LIMIT
            ? t.previewAllCount(model.totalCount)
            : t.previewDetails}
        </button>
      </div>
    </div>
  );
}
