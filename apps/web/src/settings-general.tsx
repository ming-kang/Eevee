import { type EngineSettings, isValidProxyUrl, type NetworkProxy } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { api, useQuery } from "./api.ts";
import { Appearance } from "./appearance.tsx";
import {
  notificationsEnabled,
  requestNotifications,
  setNotificationsEnabled,
} from "./attention.ts";
import { readSendShortcut, type SendShortcut, writeSendShortcut } from "./composer-gates.ts";
import { checkFields } from "./form-errors.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { normalizeProxyInput } from "./network-proxy-core.ts";
import { ConfigBackup } from "./settings-backup.tsx";
import { DiagnosticsPanel } from "./settings-diagnostics.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { ErrorLine } from "./ui.tsx";

function watchNotificationPermission(changed: () => void) {
  window.addEventListener("focus", changed);
  let status: PermissionStatus | undefined;
  let stopped = false;
  void navigator.permissions?.query({ name: "notifications" }).then(
    (found) => {
      if (stopped) return;
      status = found;
      status.addEventListener("change", changed);
    },
    () => {},
  );
  return () => {
    stopped = true;
    window.removeEventListener("focus", changed);
    status?.removeEventListener("change", changed);
  };
}

const notificationPermission = () =>
  typeof Notification === "undefined" ? undefined : Notification.permission;

function NotificationsToggle() {
  const { t } = useI18n();
  const permission = useSyncExternalStore(watchNotificationPermission, notificationPermission);
  const [wanted, setWanted] = useState(() => notificationsEnabled());
  const enabled = wanted && permission === "granted";
  const blocked = permission === "denied";
  async function toggle(next: boolean) {
    const on = next && (await requestNotifications()) === "on";
    if (!on) setNotificationsEnabled(false);
    setWanted(on);
  }
  return (
    <div className="settings-inline-row">
      <h3 id="browser-notifications">{t("System notifications")}</h3>
      <input
        type="checkbox"
        role="switch"
        aria-checked={enabled}
        className="switch"
        name="browserNotifications"
        aria-labelledby="browser-notifications"
        aria-describedby={blocked ? "browser-notifications-blocked" : undefined}
        checked={enabled}
        disabled={permission === undefined || blocked}
        onChange={(event) => void toggle(event.target.checked)}
      />
      {blocked && (
        <p id="browser-notifications-blocked" className="settings-row-note" role="status">
          {t(
            "Your browser is blocking notifications. Click the icon to the left of the address bar, allow Notifications for this site, then turn this on again.",
          )}
        </p>
      )}
    </div>
  );
}

function SendShortcutSetting() {
  const { t } = useI18n();
  const [pref, setPref] = useState<SendShortcut>(() => readSendShortcut());
  function choose(next: SendShortcut) {
    setPref(next);
    writeSendShortcut(next);
  }
  return (
    <div className="settings-inline-row">
      <h3 id="send-shortcut">{t("Send shortcut")}</h3>
      <fieldset className="segments appearance-pair" aria-labelledby="send-shortcut">
        <button
          type="button"
          className="tab"
          aria-pressed={pref === "enter"}
          onClick={() => choose("enter")}
        >
          Enter
        </button>
        <button
          type="button"
          className="tab"
          aria-pressed={pref === "mod_enter"}
          onClick={() => choose("mod_enter")}
        >
          {shortcutLabel("Mod+Enter")}
        </button>
      </fieldset>
    </div>
  );
}

function NetworkProxyForm({ proxy }: { proxy: NetworkProxy | undefined }) {
  const { t } = useI18n();
  const initial = { url: proxy?.url ?? "", noProxy: proxy?.noProxy ?? "" };
  const [values, setValues] = useState(initial);
  const url = normalizeProxyInput(values.url);
  const form = useFormAction({ invalid_proxy: "url" });
  const urlError =
    url !== "" && !isValidProxyUrl(url)
      ? t("Enter an http:// or https:// proxy URL without a path.")
      : undefined;
  return (
    <SettingsForm
      form={form}
      values={values}
      save={async () => {
        checkFields({ url: urlError });
        await api.patchSettings({
          proxy: url === "" ? null : { url, noProxy: values.noProxy },
        });
      }}
    >
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <label>
          {t("Proxy URL")}
          <input
            name="proxyUrl"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="http://127.0.0.1:7890"
            {...form.field("url", urlError ?? form.issueText("url"))}
            value={values.url}
            onChange={(event) => setValues({ ...values, url: event.target.value })}
            onBlur={() => setValues({ ...values, url })}
          />
          <FieldError id={form.errorId("url")} message={urlError ?? form.issues.url} />
        </label>
        <label>
          {t("Bypass proxy for")}
          <input
            name="noProxy"
            autoComplete="off"
            spellCheck={false}
            placeholder="corp.example, 192.168.1.10"
            value={values.noProxy}
            onChange={(event) => setValues({ ...values, noProxy: event.target.value })}
          />
        </label>
      </div>
    </SettingsForm>
  );
}

function RouterInstructionsForm({ instructions }: { instructions: string | undefined }) {
  const { t } = useI18n();
  const [text, setText] = useState(instructions ?? "");
  const form = useFormAction();
  const noteId = useId();
  return (
    <SettingsForm
      form={form}
      values={text}
      save={async () => {
        await api.patchSettings({ routerInstructions: text.trim() ? text : null });
      }}
    >
      <textarea
        name="routerInstructions"
        rows={5}
        aria-label={t("Router instructions")}
        aria-describedby={noteId}
        placeholder={t("For example: answer in Chinese and keep reports short.")}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <p id={noteId} className="text-xs text-muted">
        {t(
          "The Router follows these in every project, on top of its built-in guidance. A project’s own Router instructions replace them.",
        )}
      </p>
    </SettingsForm>
  );
}

export type GeneralSetting =
  | "appearance"
  | "input"
  | "router"
  | "network"
  | "backup"
  | "diagnostics";

function Group({
  id,
  title,
  target,
  children,
}: {
  id: GeneralSetting;
  title: LocaleKey;
  target?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (target === id) ref.current?.scrollIntoView();
  }, [target, id]);
  return (
    <section ref={ref} className="settings-group" aria-label={t(title)}>
      <h4>{t(title)}</h4>
      {children}
    </section>
  );
}

function SavedSettings({ children }: { children: (settings: EngineSettings) => ReactNode }) {
  const { data, error } = useQuery(api.getSettings);
  return (
    <>
      <ErrorLine message={error} />
      {data && children(data)}
    </>
  );
}

export function GeneralTab({ target }: { target?: string }) {
  const { t } = useI18n();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(target === "diagnostics");
  return (
    <>
      <Group id="appearance" title="Appearance" target={target}>
        <Appearance />
      </Group>
      <Group id="input" title="Input and notifications" target={target}>
        <SendShortcutSetting />
        <NotificationsToggle />
      </Group>
      <Group id="router" title="Router instructions" target={target}>
        <SavedSettings>
          {({ routerInstructions }) => <RouterInstructionsForm instructions={routerInstructions} />}
        </SavedSettings>
      </Group>
      <Group id="network" title="Network proxy" target={target}>
        <SavedSettings>{({ proxy }) => <NetworkProxyForm proxy={proxy} />}</SavedSettings>
      </Group>
      <Group id="backup" title="Backup" target={target}>
        <ConfigBackup />
      </Group>
      <Group id="diagnostics" title="Diagnostics" target={target}>
        <details
          className="group"
          open={diagnosticsOpen}
          onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 py-2 text-sm font-medium [&::-webkit-details-marker]:hidden">
            <ChevronRight className="text-muted group-open:rotate-90" />
            {t("Version, status and recent log")}
          </summary>
          {diagnosticsOpen && <DiagnosticsPanel />}
        </details>
      </Group>
    </>
  );
}
