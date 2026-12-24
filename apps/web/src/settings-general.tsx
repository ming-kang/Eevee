import {
  deepEqualJson,
  type EngineSettings,
  isValidProxyUrl,
  type NetworkProxy,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
import type { LocaleKey } from "./i18n-core.ts";
import { normalizeProxyInput, proxySetting } from "./network-proxy-core.ts";
import { refreshReadiness } from "./readiness.tsx";
import { ConfigBackup } from "./settings-backup.tsx";
import { DiagnosticsPanel } from "./settings-diagnostics.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { shortcutLabel } from "./shortcuts.ts";
import { ErrorLine } from "./ui.tsx";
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
          {t("Allow notifications for this site from the icon left of the address bar.")}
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
        <h3 id={`${id}-url`}>{t("Network proxy")}</h3>
        <input
          name="proxyUrl"
          className="settings-text-input"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="http://127.0.0.1:7890"
          aria-labelledby={`${id}-url`}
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
          <h3 id={`${id}-bypass`}>{t("Bypass proxy for")}</h3>
          <input
            name="noProxy"
            className="settings-text-input"
            autoComplete="off"
            spellCheck={false}
            placeholder="corp.example, 192.168.1.10"
            aria-labelledby={`${id}-bypass`}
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
      <h3 id={id}>{t("Interactive blocks in replies")}</h3>
      <input
        type="checkbox"
        role="switch"
        aria-checked={enabled}
        className="switch"
        name="genui"
        aria-labelledby={id}
        aria-describedby={`${id}-note`}
        checked={enabled}
        disabled={action.busy}
        onChange={(event) => toggle(event.target.checked)}
      />
      <p id={`${id}-note`} className="settings-row-note">
        {t("Charts, tables and controls the Router builds. When off, they show as code.")}
      </p>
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
          {({ routerInstructions, genui }) => (
            <>
              <GenuiSetting saved={genui !== false} />
              <div className="settings-block">
                <RouterInstructionsForm instructions={routerInstructions} />
              </div>
            </>
          )}
        </SavedSettings>
      </Group>
      <Group id="network" title="Network proxy" target={target}>
        <SavedSettings>{({ proxy }) => <NetworkProxySetting proxy={proxy} />}</SavedSettings>
      </Group>
      <Group id="backup" title="Backup" target={target}>
        <ConfigBackup />
      </Group>
      <Group id="diagnostics" title="Diagnostics" target={target}>
        <details
          open={diagnosticsOpen}
          onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}
        >
          <summary className="settings-inline-row">
            <h3>{t("Diagnostics")}</h3>
            <ChevronRight />
          </summary>
          {diagnosticsOpen && <DiagnosticsPanel />}
        </details>
      </Group>
    </>
  );
}
