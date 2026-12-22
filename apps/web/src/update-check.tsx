import type { UpdateCheckResponse } from "@eevee/protocol";
import { Check, Copy, ExternalLink } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { useCopyText } from "./copy-text.ts";
import { useI18n } from "./i18n.tsx";
import { ErrorLine } from "./ui.tsx";

const UPDATE_COMMAND = "ev update";
const RELEASE_NOTES_URL = "https://github.com/ming-kang/Eevee/blob/main/CHANGELOG.md";

export function UpdateCheck({ version }: { version: string }) {
  const { t } = useI18n();
  const [found, setFound] = useState<UpdateCheckResponse>();
  const action = useAction();
  const { copied, copy } = useCopyText();
  return (
    <div className="update-check">
      <div>
        <span>{version}</span>
        {found && !found.updateAvailable ? (
          <span className="text-muted" role="status">
            {t("Up to date")}
          </span>
        ) : (
          !found && (
            <button
              type="button"
              className="tab"
              disabled={action.busy}
              onClick={() => void action.run(async () => setFound(await api.checkForUpdate()))}
            >
              {t(action.busy ? "Checking…" : "Check for updates")}
            </button>
          )
        )}
      </div>
      {found?.updateAvailable && (
        <div className="update-found" role="status">
          <p>
            {t("Version {version} is available. To install it, run this in a terminal:", {
              version: found.latestVersion,
            })}
          </p>
          <div>
            <code>{UPDATE_COMMAND}</code>
            <button
              type="button"
              className="icon"
              aria-label={t("Copy command")}
              title={t("Copy command")}
              onClick={() => void copy(UPDATE_COMMAND)}
            >
              {copied ? <Check /> : <Copy />}
            </button>
            <a href={RELEASE_NOTES_URL} target="_blank" rel="noreferrer" className="tab">
              <ExternalLink /> {t("What’s new")}
            </a>
          </div>
        </div>
      )}
      <ErrorLine message={action.error} />
    </div>
  );
}
