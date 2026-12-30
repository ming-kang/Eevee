import type { AuthType, ProviderDetail } from "@eevee/protocol";
import { LogOut } from "lucide-react";
import { useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { LoginDialog } from "../login/LoginDialog.tsx";
import { loginText } from "../login/labels.ts";
import { Confirm, settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import type { RoleBindings } from "../surfaces/settings/models.ts";
import { Button, Dialog, ErrorBanner, pushToast } from "../ui/index.ts";
import { SecretField } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import { RoleUsage } from "./RoleUsage.tsx";

function KeyEditor({
  bindings,
  provider,
  title,
  close,
  success,
}: {
  success: () => void;
  bindings: RoleBindings;
  provider: ProviderDetail;
  title: string;
  close: () => void;
}) {
  const t = useLabels();
  const [value, setValue] = useState("");
  const [discard, setDiscard] = useState(false);
  const task = useTask();
  const cancel = () => {
    if (task.busy) return;
    if (value) setDiscard(true);
    else close();
  };
  return (
    <Dialog open title={`${provider.name} · ${title}`} onClose={cancel} width="sm">
      <form
        className="pv-stack"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!value.trim()) return;
          void task.run(async () => {
            await client.setProviderApiKey(provider.id, { key: value.trim() });
            settingsChanged();
            pushToast({ title: t.keySaved, tone: "success" });
            success();
          });
        }}
      >
        <RoleUsage bindings={bindings} provider={provider.id} />
        <fieldset className="pv-stack" disabled={task.busy}>
          <SecretField
            value={value}
            change={(next) => {
              task.clear();
              setValue(next);
            }}
          />
        </fieldset>
        {task.error != null && <ErrorBanner error={safeProblem(task.error, [value])} />}
        <div className="st-actions">
          <Button disabled={task.busy} onClick={cancel}>
            {t.cancel}
          </Button>
          <Button variant="solid" type="submit" disabled={!value.trim()} loading={task.busy}>
            {t.save}
          </Button>
        </div>
      </form>
      {discard && (
        <Confirm
          title={t.discard}
          confirm={t.discard}
          danger
          onClose={() => setDiscard(false)}
          onConfirm={close}
        >
          {t.unsaved}
        </Confirm>
      )}
    </Dialog>
  );
}

export function ProviderAuth({
  provider,
  bindings,
  connected,
}: {
  provider: ProviderDetail;
  bindings: RoleBindings;
  connected?: () => void;
}) {
  const t = useLabels();
  const locale = useLocale();
  const [dialog, setDialog] = useState<AuthType | "key" | "logout">();
  const task = useTask();
  const { authMethods, authType, configured } = provider;
  const close = () => {
    task.clear();
    setDialog(undefined);
  };
  const success = () => {
    close();
    connected?.();
  };
  const keyLabel = authType === "api_key" ? t.replaceKey : t.setKey;
  const remove = authType === "api_key" ? t.removeKey : t.logout;
  const login =
    authType === "oauth"
      ? t.again
      : authMethods.oauthLabel
        ? loginText(authMethods.oauthLabel, locale)
        : t.login;
  const type = authType === "api_key" ? t.key : authType === "oauth" ? "OAuth" : t.configured;
  return (
    <section>
      {!connected && <h3 className="pv-subhead">{t.auth}</h3>}
      {provider.id === "openai-codex" && <p className="st-note">{t.codexHint}</p>}
      <div className="st-row">
        <span className="st-note">
          {configured
            ? [type, provider.authAccountLabel ?? provider.authSource].filter(Boolean).join(" · ")
            : t.notConfigured}
        </span>
        <div className="pv-actions">
          {provider.canSignOut && (
            <Button size="sm" onClick={() => setDialog("logout")}>
              {remove}
            </Button>
          )}
          {authMethods.oauth && (
            <Button variant={configured ? "outline" : "solid"} onClick={() => setDialog("oauth")}>
              {login}
            </Button>
          )}
          {authMethods.apiKeyLogin && (
            <Button variant="outline" onClick={() => setDialog("api_key")}>
              {t.keyLogin}
            </Button>
          )}
          {authMethods.apiKey && (
            <Button
              variant={configured || authMethods.oauth ? "outline" : "solid"}
              onClick={() => setDialog("key")}
            >
              {keyLabel}
            </Button>
          )}
        </div>
      </div>
      {dialog === "key" && (
        <KeyEditor
          bindings={bindings}
          provider={provider}
          title={keyLabel}
          close={close}
          success={success}
        />
      )}
      {(dialog === "oauth" || dialog === "api_key") && (
        <LoginDialog
          api={client}
          id={provider.id}
          type={dialog}
          title={`${provider.name} · ${dialog === "oauth" ? login : t.keyLogin}`}
          onClose={close}
          onSuccess={() => {
            settingsChanged();
            pushToast({ title: t.signedIn, tone: "success" });
            connected?.();
          }}
        />
      )}
      {dialog === "logout" && (
        <Confirm
          title={`${provider.name} · ${remove}`}
          confirm={remove}
          danger
          icon={<LogOut size={15} />}
          onClose={close}
          busy={task.busy}
          error={task.error}
          onConfirm={() =>
            void task.run(async () => {
              await client.logoutProvider(provider.id);
              settingsChanged();
              close();
            })
          }
        >
          {t.removeHint}
          <RoleUsage bindings={bindings} provider={provider.id} />
        </Confirm>
      )}
    </section>
  );
}
