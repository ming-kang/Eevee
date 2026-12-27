import { deepEqualJson, isValidProxyUrl, type NetworkProxy } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { type KeyboardEvent, useId, useState, useSyncExternalStore } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Appearance } from "./appearance.tsx";
import {
  notificationsEnabled,
  requestNotifications,
  setNotificationsEnabled,
} from "./attention.ts";
import { readSendShortcut, type SendShortcut, writeSendShortcut } from "./composer-gates.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { saveGenuiEnabled } from "./genui/enabled.ts";
import { useI18n } from "./i18n.tsx";
import { normalizeProxyInput, proxySetting } from "./network-proxy-core.ts";
import { refreshReadiness } from "./readiness.tsx";
import { ConfigBackup } from "./settings-backup.tsx";
import { DiagnosticsPanel } from "./settings-diagnostics.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { shortcutLabel } from "./shortcuts.ts";
import { ErrorLine, Loading } from "./ui.tsx";
import { useUnsavedForm } from "./unsaved-forms.tsx";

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
      <div className="settings-row-label">
        <label htmlFor="browser-notifications">{t("System notifications")}</label>
        {blocked && (
          <p id="browser-notifications-blocked" role="status">
            {t("Allow notifications for this site from the icon left of the address bar.")}
          </p>
        )}
      </div>
      <input
        type="checkbox"
        role="switch"
        aria-checked={enabled}
        className="switch"
        name="browserNotifications"
        id="browser-notifications"
        aria-describedby={blocked ? "browser-notifications-blocked" : undefined}
        checked={enabled}
        disabled={permission === undefined || blocked}
        onChange={(event) => void toggle(event.target.checked)}
      />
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
      <span id="send-shortcut">{t("Send shortcut")}</span>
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

function NetworkProxySetting({ proxy }: { proxy: NetworkProxy | undefined }) {
  const { t } = useI18n();
  const id = useId();
  const action = useAction();
  const [saved, setSaved] = useState<NetworkProxy | null>(proxy ?? null);
  const [values, setValues] = useState({ url: proxy?.url ?? "", noProxy: proxy?.noProxy ?? "" });
  const next = proxySetting(values);
  const valid = !next || isValidProxyUrl(next.url);
  const dirty = !deepEqualJson(next, saved);
  useUnsavedForm(dirty);

  function commit() {
    setValues((current) => ({ ...current, url: normalizeProxyInput(current.url) }));
    if (!valid || !dirty) return;
    setSaved(next);
    void action.run(async () => {
      try {
        await api.patchSettings({ proxy: next });
        refreshReadiness();
      } catch (error) {
        setSaved(saved);
        throw error;
      }
    });
  }
  const commitOnEnter = (event: KeyboardEvent) => {
    if (event.key === "Enter") commit();
  };

  return (
    <>
      <div className="settings-inline-row">
        <label htmlFor={`${id}-url`}>{t("Network proxy")}</label>
        <input
          name="proxyUrl"
          className="settings-text-input"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="http://127.0.0.1:7890"
          id={`${id}-url`}
          aria-invalid={!valid || undefined}
          aria-describedby={valid ? undefined : `${id}-error`}
          value={values.url}
          onChange={(event) => setValues({ ...values, url: event.target.value })}
          onBlur={commit}
          onKeyDown={commitOnEnter}
        />
        <FieldError
          id={`${id}-error`}
          message={valid ? undefined : t("Enter an http:// or https:// proxy URL without a path.")}
        />
        <ErrorLine message={action.error} />
      </div>
      {next && (
        <div className="settings-inline-row">
          <label htmlFor={`${id}-bypass`}>{t("Bypass proxy for")}</label>
          <input
            name="noProxy"
            className="settings-text-input"
            autoComplete="off"
            spellCheck={false}
            placeholder="corp.example, 192.168.1.10"
            id={`${id}-bypass`}
            value={values.noProxy}
            onChange={(event) => setValues({ ...values, noProxy: event.target.value })}
            onBlur={commit}
            onKeyDown={commitOnEnter}
          />
        </div>
      )}
    </>
  );
}

function GenuiSetting({ saved }: { saved: boolean }) {
  const { t } = useI18n();
  const id = useId();
  const action = useAction();
  const [enabled, setEnabled] = useState(saved);
  function toggle(next: boolean) {
    setEnabled(next);
    void action.run(async () => {
      try {
        await saveGenuiEnabled(next);
      } catch (error) {
        setEnabled(!next);
        throw error;
      }
    });
  }
  return (
    <div className="settings-inline-row">
      <div className="settings-row-label">
        <label htmlFor={id}>{t("Interactive blocks in replies")}</label>
        <p id={`${id}-note`}>
          {t("Charts, tables and controls the Router builds. When off, they show as code.")}
        </p>
      </div>
      <input
        type="checkbox"
        role="switch"
        aria-checked={enabled}
        className="switch"
        name="genui"
        id={id}
        aria-describedby={`${id}-note`}
        checked={enabled}
        disabled={action.busy}
        onChange={(event) => toggle(event.target.checked)}
      />
      <ErrorLine message={action.error} />
    </div>
  );
}

function RouterInstructionsForm({ instructions }: { instructions: string | undefined }) {
  const { t } = useI18n();
  const [text, setText] = useState(instructions ?? "");
  const form = useFormAction();
  return (
    <SettingsForm
      form={form}
      values={text}
      save={async () => {
        await api.patchSettings({ routerInstructions: text.trim() ? text : null });
      }}
    >
      <label>
        {t("Default Router instructions")}
        <textarea
          name="routerInstructions"
          rows={5}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
    </SettingsForm>
  );
}

export type GeneralSetting =
  "appearance" | "input" | "router" | "network" | "backup" | "diagnostics";

function scrollOnOpen(element: HTMLElement | null) {
  if (!element) return;
  const frame = requestAnimationFrame(() => element.scrollIntoView());
  return () => cancelAnimationFrame(frame);
}

export function GeneralTab({ target }: { target?: string }) {
  const { t } = useI18n();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(target === "diagnostics");
  const { data: settings, error } = useQuery(api.getSettings);
  const loading = !settings && !error;
  const anchor = (id: GeneralSetting) => {
    if (id !== target || (loading && id !== "appearance" && id !== "input")) return;
    return scrollOnOpen;
  };

  return (
    <>
      <section
        ref={anchor("appearance")}
        className="settings-group"
        aria-labelledby="settings-appearance"
      >
        <h4 id="settings-appearance">{t("Appearance")}</h4>
        <Appearance />
      </section>
      <section ref={anchor("input")} className="settings-group" aria-labelledby="settings-input">
        <h4 id="settings-input">{t("Input and notifications")}</h4>
        <SendShortcutSetting />
        <NotificationsToggle />
      </section>
      <ErrorLine message={error} />
      {loading && <Loading />}
      {settings && (
        <section
          ref={anchor("router")}
          className="settings-group"
          aria-labelledby="settings-router"
        >
          <h4 id="settings-router">{t("Router")}</h4>
          <GenuiSetting saved={settings.genui !== false} />
          <RouterInstructionsForm instructions={settings.routerInstructions} />
        </section>
      )}
      <section className="settings-group" aria-labelledby="settings-advanced">
        <h4 id="settings-advanced">{t("Advanced options")}</h4>
        {settings && (
          <div ref={anchor("network")}>
            <NetworkProxySetting proxy={settings.proxy} />
          </div>
        )}
        <div ref={anchor("backup")}>
          <ConfigBackup />
        </div>
        <details
          ref={anchor("diagnostics")}
          open={diagnosticsOpen}
          onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}
        >
          <summary className="settings-inline-row">
            {t("Diagnostics")}
            <ChevronRight />
          </summary>
          {diagnosticsOpen && <DiagnosticsPanel />}
        </details>
      </section>
    </>
  );
}
