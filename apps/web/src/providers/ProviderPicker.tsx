import type { ProviderSummary } from "@eevee/protocol";
import { ArrowLeft, ChevronRight, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { loginText } from "../login/labels.ts";
import type { Role, RoleBindings } from "../surfaces/settings/models.ts";
import { Button, Dialog, ErrorBanner, Spinner } from "../ui/index.ts";
import { ConnectionDialog } from "./ConnectionDialog.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import { movePickerFocus, PickerSearch } from "./PickerSearch.tsx";
import { ProviderAuth } from "./ProviderAuth.tsx";
import { providerMatches, providerStep } from "./provider-list.ts";
import { RoleUsage } from "./RoleUsage.tsx";

export function ProviderPicker({
  providers,
  unauthenticated,
  bindings,
  role,
  close,
  connected,
  manage,
}: {
  providers: ProviderSummary[];
  unauthenticated: ReadonlySet<string>;
  bindings: RoleBindings;
  role?: Role;
  close: () => void;
  connected: (id: string) => void;
  manage: (id: string) => void;
}) {
  const t = useLabels();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [selected, select] = useState<ProviderSummary>();
  const [custom, setCustom] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const catalog = useQuery("catalog", custom, client.getProviderCatalog);
  const detail = useQuery(`auth:${selected?.id}`, !!selected, (signal) =>
    client.getProviderDetail(selected?.id ?? "", signal),
  );
  const title = role ? `${role} · ${t.connectProvider}` : t.connectProvider;
  const back = () => {
    select(undefined);
    setCustom(false);
  };
  const matches = providerMatches(providers, query);
  const choose = (provider?: ProviderSummary) => {
    if (!provider) setCustom(true);
    else if (providerStep(provider, unauthenticated) === "connected") connected(provider.id);
    else select(provider);
  };
  if (custom && catalog.data)
    return (
      <ConnectionDialog
        catalog={catalog.data}
        taken={new Set(providers.map((p) => p.id))}
        changed={({ provider }) => {
          setCustom(false);
          choose(provider);
        }}
        close={() => setCustom(false)}
      />
    );
  if (custom || selected) {
    const request = custom ? catalog : detail;
    return (
      <Dialog
        key="setup"
        open
        title={selected ? (role ? `${role} · ${selected.name}` : selected.name) : t.newCustom}
        onClose={back}
        footer={
          <>
            <Button className="pv-start" onClick={back}>
              <ArrowLeft size={15} />
              {t.back}
            </Button>
            {selected && <Button onClick={() => manage(selected.id)}>{t.manage}</Button>}
          </>
        }
      >
        {request.error != null ? (
          <ErrorBanner error={safeProblem(request.error)} onRetry={request.refresh} />
        ) : selected && detail.data ? (
          <>
            <RoleUsage bindings={bindings} provider={selected.id} />
            <ProviderAuth
              provider={detail.data.provider}
              bindings={bindings}
              connected={() => connected(selected.id)}
            />
          </>
        ) : (
          <Spinner />
        )}
      </Dialog>
    );
  }
  return (
    <Dialog
      key="list"
      open
      className="pv-picker"
      title={title}
      initialFocusRef={input}
      onClose={close}
      footer={
        <Button className="pv-start" onClick={() => setCustom(true)}>
          <Plus size={15} />
          {t.newCustom}
        </Button>
      }
    >
      <PickerSearch
        input={input}
        label={t.search}
        query={query}
        change={setQuery}
        submit={() => choose(matches[0])}
      />
      {!matches.length && <p className="st-note">{t.noResults}</p>}
      {matches.map((p) => {
        const method =
          p.authMethods.oauthLabel ??
          p.authMethods.oauthName ??
          (p.authMethods.apiKey ? t.key : "");
        return (
          <button
            type="button"
            key={p.id}
            className="pv-option-row"
            title={p.id}
            onKeyDown={movePickerFocus}
            onClick={() => choose(p)}
          >
            <span>
              {p.name}
              {p.id === "openai-codex" && ` · ${t.legacy}`}
            </span>
            <span className="st-note">
              {unauthenticated.has(p.id)
                ? t.notConfigured
                : p.configured
                  ? t.connected
                  : loginText(method, locale)}
            </span>
            <ChevronRight size={15} />
          </button>
        );
      })}
    </Dialog>
  );
}
