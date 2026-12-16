import type {
  ModelChoice,
  ModelProfile,
  ModelProfilesDocument,
  Ticket,
  TicketWorker,
} from "@eevee/protocol";
import { Check, ChevronDown } from "lucide-react";
import { useId, useLayoutEffect } from "react";
import { api, type useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { ErrorLine } from "./ui.tsx";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function RunProfile({ worker, profile }: { worker?: TicketWorker; profile?: ModelProfile }) {
  const { t } = useI18n();
  const label = worker?.profile ?? worker?.model?.modelId;
  if (!label) return null;
  const title = [label, profile?.description, worker?.model && modelLabel(worker.model, true)]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="worker-profile-pill" title={title}>
      <span className="sr-only">{t("Model profile")}: </span>
      {label}
    </span>
  );
}

export function TicketProfilePicker({
  projectId,
  ticket,
  action,
  data,
  error,
  defaultWorkerModel,
}: {
  projectId: string;
  ticket: Ticket;
  action: ReturnType<typeof useAction>;
  data?: ModelProfilesDocument;
  error?: string;
  defaultWorkerModel?: ModelChoice;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover("down", 340);
  const id = useId();
  const label = ticket.profile ?? t("Default");
  useLayoutEffect(() => {
    if (!open) return;
    const panel = popover.current;
    (
      panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
      panel?.querySelector("button")
    )?.focus();
  }, [open, popover]);

  function select(profile: string | null) {
    close(true);
    void action.run(async () => {
      await api.updateTicket(projectId, ticket.id, { profile });
    });
  }
  return (
    <>
      <button
        type="button"
        className="composer-hint picker-trigger board-profile-trigger"
        ref={trigger}
        aria-label={`${t("Model profile")}: ${label}`}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        disabled={action.busy}
        onClick={() => setOpen(!open)}
      >
        <span className="truncate">{label}</span>
        <ChevronDown />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover profile-popover"
          ref={popover}
          id={id}
          role="dialog"
          aria-label={t("Model profile")}
          style={position}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = Array.from(popover.current?.querySelectorAll("button") ?? []);
              const row =
                event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
              buttons[
                (row + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length
              ]?.focus();
            }
          }}
        >
          <div className="picker-scroll scroll">
            <button
              type="button"
              className="picker-row"
              aria-pressed={!ticket.profile}
              onClick={() => select(null)}
            >
              <span className="picker-check">{!ticket.profile && <Check />}</span>
              <span className="profile-row-heading grow">
                <span className="truncate">{t("Default")}</span>
                <span
                  className="profile-model truncate"
                  title={
                    defaultWorkerModel
                      ? modelLabel(defaultWorkerModel, true)
                      : t("Default Worker model")
                  }
                >
                  {defaultWorkerModel ? modelLabel(defaultWorkerModel) : t("Not set")}
                </span>
              </span>
            </button>
            {data?.profiles.map((profile) => (
              <button
                type="button"
                className="picker-row profile-row"
                key={profile.id}
                aria-pressed={ticket.profile === profile.id}
                onClick={() => select(profile.id)}
              >
                <span className="picker-check">{ticket.profile === profile.id && <Check />}</span>
                <span className="profile-row-details">
                  <span className="profile-row-heading">
                    <span className="truncate">{profile.id}</span>
                    <span
                      className="profile-model truncate"
                      title={modelLabel(profile.model, true)}
                    >
                      {modelLabel(profile.model)}
                    </span>
                  </span>
                  <span className="profile-description truncate" title={profile.description}>
                    {profile.description}
                  </span>
                </span>
              </button>
            ))}
            <ErrorLine message={error} />
          </div>
        </div>
      )}
    </>
  );
}
