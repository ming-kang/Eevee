import type { LucideIcon } from "lucide-react";
import {
  FileCode,
  FileQuestion,
  FileSpreadsheet,
  FileWarning,
  FileX,
  ImageOff,
  MonitorX,
} from "lucide-react";
import { type DocumentProblem, problemCopy } from "./document-problem.ts";
import type { NativeActions } from "./document-toolbar.tsx";
import { useI18n } from "./i18n.tsx";

const icons: Record<DocumentProblem, LucideIcon> = {
  missing: FileX,
  "too-large": FileWarning,
  encoding: FileQuestion,
  unreadable: FileWarning,
  unsupported: FileQuestion,
  image: ImageOff,
  media: MonitorX,
  pdf: MonitorX,
  workbook: FileSpreadsheet,
  word: FileWarning,
  diff: FileWarning,
  code: FileCode,
};

export type DocumentNoticeActions = {
  readonly native: NativeActions;
  readonly limit: number;
  readonly close: () => void;
  readonly retry: () => void;
};

export function DocumentNotice({
  problem,
  actions,
}: {
  problem: DocumentProblem;
  actions: DocumentNoticeActions;
}) {
  const { t } = useI18n();
  const { title, action } = problemCopy[problem];
  const Icon = icons[problem];
  const { native } = actions;
  const [label, run] = {
    close: ["Close file", actions.close] as const,
    native: native.open
      ? (["Open in default app", native.open] as const)
      : (["Show in folder", native.reveal] as const),
    retry: ["Retry", actions.retry] as const,
  }[action];
  return (
    <div className="inspector-empty scroll" role="status">
      <Icon aria-hidden="true" />
      <h2>{t(title, { limit: actions.limit / (1024 * 1024) })}</h2>
      <button type="button" className="button" onClick={run}>
        {t(label)}
      </button>
    </div>
  );
}
