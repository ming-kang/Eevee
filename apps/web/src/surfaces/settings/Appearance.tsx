import { Check, Minus, Monitor, Moon, Plus, RotateCcw, Sun } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  readSendShortcut,
  type SendShortcut,
  writeSendShortcut,
} from "../../composer/send-shortcut.ts";
import { client } from "../../lib/client.ts";
import { preference } from "../../render/genui/preference.ts";
import { THEME_PRESETS, useThemeSettings } from "../../store/settings-store.ts";
import { ErrorBanner, IconButton, SegmentedControl, Spinner } from "../../ui/index.ts";
import { Setting, settingsChanged, useSettings, useTask } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { Network } from "./Network.tsx";
import type { GeneralTarget } from "./navigation.ts";

const notificationsKey = "eevee:browser-notifications";

function subscribe(listener: () => void) {
  window.addEventListener("focus", listener);
  window.addEventListener("storage", listener);
  window.addEventListener("eevee:browser-settings", listener);
  return () => {
    window.removeEventListener("focus", listener);
    window.removeEventListener("storage", listener);
    window.removeEventListener("eevee:browser-settings", listener);
  };
}

function notificationSetting() {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  try {
    return Notification.permission === "granted" && localStorage.getItem(notificationsKey) === "1"
      ? "on"
      : "off";
  } catch {
    return "off";
  }
}

function InputSettings() {
  const t = useLabels();
  const task = useTask();
  const shortcut = useSyncExternalStore(subscribe, readSendShortcut);
  const status = useSyncExternalStore(subscribe, notificationSetting);
  const blocked = status === "blocked" || status === "unsupported";
  function setShortcut(value: SendShortcut) {
    void task.run(async () => {
      writeSendShortcut(value);
      window.dispatchEvent(new Event("eevee:browser-settings"));
    });
  }
  function toggleNotifications(on: boolean) {
    void task.run(async () => {
      const enabled =
        on &&
        (Notification.permission === "granted" ||
          (await Notification.requestPermission()) === "granted");
      localStorage.setItem(notificationsKey, enabled ? "1" : "0");
      window.dispatchEvent(new Event("eevee:browser-settings"));
    });
  }
  return (
    <>
      <h2 className="st-heading">{t.input}</h2>
      <Setting label={t.shortcut}>
        <SegmentedControl
          label={t.shortcut}
          value={shortcut}
          options={[
            { value: "enter", label: "Enter" },
            {
              value: "mod_enter",
              label: /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ Enter" : "Ctrl + Enter",
            },
          ]}
          onChange={setShortcut}
        />
      </Setting>
      <Setting
        label={
          <span id="st-notification-label" tabIndex={-1}>
            {t.notifications}
          </span>
        }
        hint={blocked && t[status]}
      >
        <input
          id="st-notification"
          type="checkbox"
          role="switch"
          className="st-switch"
          aria-label={t.notifications}
          aria-checked={status === "on"}
          checked={status === "on"}
          disabled={blocked || task.busy}
          onChange={(event) => toggleNotifications(event.currentTarget.checked)}
        />
      </Setting>
      {task.error != null && <ErrorBanner error={task.error} />}
    </>
  );
}

function InteractiveContent({ settings }: { settings: ReturnType<typeof useSettings> }) {
  const t = useLabels();
  const task = useTask();
  const enabled = settings.data?.genui !== false;
  const toggle = () =>
    void task.run(async () => {
      const saved = await client.patchSettings({ genui: !enabled });
      preference.update(saved.genui !== false);
      settingsChanged();
    });
  return (
    <>
      <h2 className="st-heading">{t.global}</h2>
      {settings.error != null ? (
        <ErrorBanner error={settings.error} onRetry={settings.refresh} />
      ) : settings.data ? (
        <Setting label={t.genui} hint={t.genuiNote}>
          <input
            type="checkbox"
            className="st-switch"
            role="switch"
            aria-label={t.genui}
            aria-checked={enabled}
            checked={enabled}
            disabled={task.busy || settings.loading}
            onChange={toggle}
          />
        </Setting>
      ) : (
        <Spinner />
      )}
      {task.error != null && <ErrorBanner error={task.error} />}
    </>
  );
}

const targets: Record<GeneralTarget, string> = {
  theme: '.st-preset[aria-pressed="true"]',
  language: '.st-language [aria-pressed="true"]',
  font: '.st-font [aria-pressed="true"]',
  "font-size": ".st-stepper input",
  notifications: "#st-notification:enabled",
  proxy: "#st-proxy",
};

export function Appearance({ active, target }: { active: boolean; target?: GeneralTarget }) {
  const t = useLabels();
  const engine = useSettings(active);
  const waitingForProxy = target === "proxy" && !engine.data && engine.loading;
  useEffect(() => {
    if (!active || !target || waitingForProxy) return;
    const control =
      document.querySelector<HTMLElement>(targets[target]) ??
      (target === "notifications"
        ? document.getElementById("st-notification-label")
        : document.getElementById("st-network"));
    if (!control) return;
    control.focus({ preventScroll: true });
    control.scrollIntoView({ block: "center", inline: "nearest" });
  }, [active, target, waitingForProxy]);
  const settings = useThemeSettings();
  const { fontSize, setFontSize } = settings;
  const [number, setNumber] = useState<string>();
  return (
    <>
      <h2 className="st-heading">{t.browser}</h2>
      <Setting label={t.scheme}>
        <SegmentedControl
          className="st-modes"
          label={t.scheme}
          value={settings.preference}
          options={[
            {
              value: "system",
              label: (
                <>
                  <Monitor size={14} />
                  {t.system}
                </>
              ),
            },
            {
              value: "light",
              label: (
                <>
                  <Sun size={14} />
                  {t.light}
                </>
              ),
            },
            {
              value: "dark",
              label: (
                <>
                  <Moon size={14} />
                  {t.dark}
                </>
              ),
            },
          ]}
          onChange={settings.setPreference}
        />
      </Setting>
      <fieldset className="st-presets" aria-label={t.theme}>
        {THEME_PRESETS.map((preset) => (
          <button
            type="button"
            key={preset}
            className="st-preset"
            data-preset={preset}
            aria-pressed={settings.preset === preset}
            onClick={() => settings.setPreset(preset)}
          >
            <span aria-hidden="true" className="st-sample">
              <span />
            </span>
            {t[preset]}
            {preset === settings.preset && <Check size={14} aria-hidden="true" />}
          </button>
        ))}
      </fieldset>
      <Setting label={t.size} hint={t.sizeNote}>
        <div className="st-inline">
          {fontSize !== 16 && (
            <IconButton aria-label={t.resetSize} onClick={() => setFontSize(16)}>
              <RotateCcw size={14} />
            </IconButton>
          )}
          <div className="st-stepper">
            <IconButton
              aria-label={t.decrease}
              disabled={fontSize <= 12}
              onClick={() => setFontSize(fontSize - 1)}
            >
              <Minus size={14} />
            </IconButton>
            <label>
              <input
                type="number"
                inputMode="numeric"
                aria-label={t.size}
                min={12}
                max={20}
                value={number ?? fontSize}
                onChange={(event) => {
                  const value = event.currentTarget.valueAsNumber;
                  setNumber(event.currentTarget.value);
                  if (Number.isInteger(value) && value >= 12 && value <= 20) setFontSize(value);
                }}
                onBlur={() => {
                  if (number && Number(number) > 0) setFontSize(Number(number));
                  setNumber(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />{" "}
              px
            </label>
            <IconButton
              aria-label={t.increase}
              disabled={fontSize >= 20}
              onClick={() => setFontSize(fontSize + 1)}
            >
              <Plus size={14} />
            </IconButton>
          </div>
        </div>
      </Setting>
      <div className="st-reading">
        一本书可以有很多种读法。
        <br />
        Take a moment to read. <code>page 42</code>
      </div>
      <Setting label={t.font}>
        <SegmentedControl
          className="st-font"
          label={t.font}
          value={settings.proseFont}
          options={[
            { value: "wenkai", label: t.wenkai },
            { value: "sans", label: t.sans },
            { value: "mono", label: t.mono },
          ]}
          onChange={settings.setProseFont}
        />
      </Setting>
      <Setting label={t.language}>
        <SegmentedControl
          className="st-language"
          label={t.language}
          value={settings.locale}
          options={[
            { value: "zh-CN", label: <span lang="zh-CN">中文</span> },
            { value: "en", label: <span lang="en">English</span> },
          ]}
          onChange={settings.setLocale}
        />
      </Setting>
      <InputSettings />
      <InteractiveContent settings={engine} />
      <Network settings={engine} />
    </>
  );
}
