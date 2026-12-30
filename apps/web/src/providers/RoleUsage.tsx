import { type RoleBindings, roleUsage } from "../surfaces/settings/models.ts";
import { useLabels } from "./labels.ts";

export function RoleUsage({
  bindings,
  provider,
  modelId,
}: {
  bindings: RoleBindings;
  provider: string;
  modelId?: string;
}) {
  const t = useLabels();
  const { current, pending } = roleUsage(bindings.saved, bindings.draft, provider, modelId);
  if (!current.length && !pending.length) return null;
  return (
    <div className="pv-usage">
      {!!current.length && (
        <div>
          {t.currentRoles} · {current.join(", ")}
        </div>
      )}
      {!!pending.length && (
        <div>
          {t.pendingRoles} · {pending.join(", ")}
        </div>
      )}
    </div>
  );
}
