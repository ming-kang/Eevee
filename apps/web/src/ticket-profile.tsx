import type { ModelChoice, TicketWorker } from "@eevee/protocol";
import { useI18n } from "./i18n.tsx";
import { thinkingLevelLabel } from "./model-picker-core.ts";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function RunProfile({ worker }: { worker: TicketWorker }) {
  const { t } = useI18n();
  const label = worker.profile ?? worker.model?.modelId;
  if (!label) return null;
  const title = [label, worker.model && modelLabel(worker.model, true)].filter(Boolean).join("\n");
  return (
    <span className="worker-profile-pill" title={title}>
      <span className="sr-only">{t("Model profile")}: </span>
      {label}
    </span>
  );
}
