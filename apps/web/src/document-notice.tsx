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
import { Fragment } from "react";
import {
  type DocumentProblem,
  type DocumentProblemAction,
  problemCopy,
} from "./document-problem.ts";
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
  readonly name: string;
  readonly downloadUrl: string;
  readonly native: NativeActions;
  readonly limit: number;
  readonly browse: () => void;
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
  const { title, detail, actions: offered } = problemCopy[problem];
  const Icon = icons[problem];
  const button = (action: DocumentProblemAction) => {
    switch (action) {
      case "download":
        return (
          <a key={action} className="button" href={actions.downloadUrl} download={actions.name}>
            {t("Download file")}
          </a>
        );
      case "native":
        return (
          <Fragment key={action}>
            {actions.native.open && (
              <button type="button" className="button primary" onClick={actions.native.open}>
                {t("Open in default app")}
              </button>
            )}
            <button type="button" className="button" onClick={actions.native.reveal}>
              {t("Show in folder")}
            </button>
          </Fragment>
        );
      case "browse":
        return (
          <button key={action} type="button" className="button" onClick={actions.browse}>
            {t("Browse files")}
          </button>
        );
      case "close":
        return (
          <button key={action} type="button" className="button" onClick={actions.close}>
            {t("Close file")}
          </button>
        );
      case "retry":
        return (
          <button key={action} type="button" className="button" onClick={actions.retry}>
            {t("Retry")}
          </button>
        );
    }
  };
  return (
    <div className="inspector-empty scroll" role="status">
      <Icon aria-hidden="true" />
      <h2>{t(title)}</h2>
      <p>{t(detail, { limit: actions.limit / (1024 * 1024) })}</p>
      <div className="document-notice-actions">{offered.map(button)}</div>
    </div>
  );
}
