import type { UpdateCheckResponse } from "@eevee/protocol";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { ErrorLine } from "./ui.tsx";

const commands = {
  restart: "ev restart",
  confirm: "ev update --allow-breaking",
  update: "ev update",
};

export function UpdateCheck({ version }: { version: string }) {
  const { t } = useI18n();
  const [found, setFound] = useState<UpdateCheckResponse>();
  const action = useAction();
  if (version.startsWith("dev")) return <span>{version}</span>;
  return (
    <div className="update-check">
      <div>
        <span>{version}</span>
        {found?.action === "none" ? (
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
      {found && found.action !== "none" && (
        <div className="update-found" role="status">
          <p>
            {t(
              found.action === "restart"
                ? "Version {version} is ready. Restart when your work is finished:"
                : found.action === "confirm"
                  ? "Version {version} may require a fresh data directory. Read the release notes before confirming:"
                  : "To install version {version}, run this in a terminal:",
              {
                version: found.latestVersion,
              },
            )}
          </p>
          <div>
            <code>{commands[found.action]}</code>
            <CopyButton label="Copy command" text={commands[found.action]} />
            <a
              href={`https://github.com/ming-kang/Eevee/releases/tag/v${found.latestVersion}`}
              target="_blank"
              rel="noreferrer"
              className="tab"
            >
              <ExternalLink /> {t("What’s new")}
            </a>
          </div>
        </div>
      )}
      <ErrorLine message={action.error} />
    </div>
  );
}
