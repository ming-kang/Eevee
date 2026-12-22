import type { ProviderDetail } from "@eevee/protocol";
import { useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { Dialog } from "../ui.tsx";
import { ProviderAuth } from "./auth.tsx";

export function SignInDialog({
  provider: initial,
  close,
  done,
}: {
  provider: ProviderDetail;
  close: () => void;
  done: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const [provider, setProvider] = useState(initial);
  async function refresh() {
    const { provider: next } = await api.getProviderDetail(provider.id);
    setProvider(next);
    if (next.configured) done(next);
  }
  return (
    <Dialog
      title={t("Connect {provider}", { provider: provider.name })}
      className="provider-modal"
      onClose={close}
    >
      <ProviderAuth provider={provider} refresh={refresh} />
    </Dialog>
  );
}
