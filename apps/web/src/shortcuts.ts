import type { LocaleKey } from "./i18n-core.ts";

export const SHORTCUTS = {
  palette: ["Mod+Shift+P", "Mod+K"],
  quickOpen: ["Mod+P"],
  router: ["Alt+1"],
  board: ["Alt+2", "Mod+Shift+B"],
  history: ["Alt+3"],
  tasks: ["Alt+4"],
  files: ["Mod+Shift+E"],
  find: ["Mod+F"],
  settings: ["Mod+,"],
  projectSettings: ["Mod+Shift+,"],
  shortcuts: ["?"],
  sidebar: ["Mod+B"],
  chat: ["Mod+Alt+B"],
  focusMode: ["Mod+."],
  moveTicket: ["Alt+ArrowUp", "Alt+ArrowDown"],
  composer: ["Mod+I"],
  stop: ["Mod+Shift+Backspace"],
  sendLater: ["Alt+Enter"],
  save: ["Mod+S"],
} as const satisfies Record<string, readonly [string, ...string[]]>;

export type ShortcutName = keyof typeof SHORTCUTS;

export const SHORTCUT_SHEET: ReadonlyArray<{
  title: LocaleKey;
  rows: ReadonlyArray<readonly [ShortcutName | { keys: string }, LocaleKey]>;
}> = [
  {
    title: "Navigate",
    rows: [
      ["palette", "Command palette"],
      ["quickOpen", "Quick open file"],
      ["router", "Router"],
      ["board", "Board"],
      ["history", "Conversation history"],
      ["tasks", "Background tasks"],
      ["files", "Search files"],
      ["find", "Find"],
      ["settings", "Settings"],
      ["projectSettings", "Project settings"],
      ["shortcuts", "Keyboard shortcuts"],
      [{ keys: "↑ / ↓" }, "Move through results"],
      [{ keys: "Esc" }, "Close"],
    ],
  },
  {
    title: "Layout",
    rows: [
      ["sidebar", "Toggle sidebar"],
      ["chat", "Toggle chat"],
      ["focusMode", "Focus mode"],
      ["moveTicket", "Move ticket"],
      [{ keys: "← / →" }, "Resize divider"],
      [{ keys: "Enter" }, "Reset divider"],
    ],
  },
  {
    title: "Create",
    rows: [
      ["composer", "Focus composer"],
      ["stop", "Stop"],
      ["sendLater", "Send after this turn"],
      [{ keys: "Enter / Shift+Enter" }, "Send / new line"],
      [{ keys: "Tab" }, "Insert reference"],
      ["save", "Save"],
    ],
  },
];

type Keystroke = Pick<
  KeyboardEvent,
  "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"
>;

const apple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
const CODES: Record<string, string> = { ",": "Comma", ".": "Period" };

function pressed({ key: typed, code }: Keystroke, key: string) {
  if (/^\d$/.test(key)) return code === `Digit${key}`;
  if (key.length > 1 || key === "?") return typed === key;
  const typesLatinLetter = /^[a-z]$/i.test(typed);
  if (typesLatinLetter) return typed.toUpperCase() === key;
  return typed === key || code === (CODES[key] ?? `Key${key}`);
}

function matches(event: Keystroke, keys: string) {
  const parts = keys.split("+");
  const key = parts.pop() ?? "";
  return (
    (event.metaKey || event.ctrlKey) === parts.includes("Mod") &&
    event.altKey === parts.includes("Alt") &&
    (key === "?" || event.shiftKey === parts.includes("Shift")) &&
    pressed(event, key)
  );
}

export function matchesShortcut(event: Keystroke, name: ShortcutName) {
  return SHORTCUTS[name].some((keys) => matches(event, keys));
}

export function runShortcut(
  event: KeyboardEvent,
  actions: Partial<Record<ShortcutName, false | (() => void)>>,
) {
  if (event.defaultPrevented || event.repeat || event.isComposing) return;
  for (const name of Object.keys(SHORTCUTS) as ShortcutName[]) {
    const run = actions[name];
    if (!run || !matchesShortcut(event, name)) continue;
    event.preventDefault();
    run();
    return;
  }
}

export function shortcutLabel(keys: string, mac = apple) {
  const shown = keys.replace("ArrowUp", "↑").replace("ArrowDown", "↓");
  if (!mac) return shown.replaceAll("Mod+", "Ctrl+");
  return shown.replaceAll("Mod+", "⌘").replaceAll("Alt+", "⌥").replaceAll("Shift+", "⇧");
}

export function shortcutKeys(name: ShortcutName, mac = apple) {
  return SHORTCUTS[name].map((keys) => shortcutLabel(keys, mac)).join(" / ");
}

export function shortcutHint(label: string, name: ShortcutName) {
  return `${label} · ${shortcutLabel(SHORTCUTS[name][0])}`;
}

export function ariaShortcut(name: ShortcutName, mac = apple) {
  return SHORTCUTS[name].join(" ").replaceAll("Mod+", mac ? "Meta+" : "Control+");
}
