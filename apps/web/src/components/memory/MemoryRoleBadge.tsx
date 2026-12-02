import type { MemoryRowKind } from "@eevee/protocol";
import { useI18n } from "../../lib/i18n.ts";

export function MemoryRoleBadge({ kind }: { readonly kind: MemoryRowKind }) {
  const { t } = useI18n();
  const label =
    kind === "user"
      ? t("memory.forest.kind.user")
      : kind === "assistant"
        ? t("memory.forest.kind.assistant")
        : t("memory.forest.kind.tool");
  return (
    <span className="ev-memory-kind-badge" data-kind={kind}>
      {label}
    </span>
  );
}
