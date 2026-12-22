import type { LocaleKey } from "./i18n-core.ts";

export const SHORTCUTS = {
  palette: ["Mod+Shift+P", "Mod+K"],
  quickOpen: ["Mod+P"],
  router: ["Alt+1"],
  board: ["Alt+2", "Mod+Shift+B"],
  history: ["Alt+3"],
  files: ["Mod+Shift+E"],
  find: ["Mod+F"],
  settings: ["Mod+,"],
  projectSettings: ["Mod+Shift+,"],
  shortcuts: ["?"],
  sidebar: ["Mod+B"],
  inspector: ["Mod+Alt+B"],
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
      ["palette", "Open command palette"],
      ["quickOpen", "Quick open file"],
      ["router", "Open Router"],
      ["board", "Open Board"],
      ["history", "Open history tree"],
      ["files", "Search workspace files"],
      ["find", "Find in conversation or document"],
      ["settings", "Open settings"],
      ["projectSettings", "Open project settings"],
      ["shortcuts", "Keyboard shortcuts"],
      [{ keys: "↑ / ↓" }, "Navigate results or references"],
      [{ keys: "Esc" }, "Close dialog, Find, or drawer"],
    ],
  },
  {
    title: "Layout",
    rows: [
      ["sidebar", "Toggle sidebar"],
      ["inspector", "Toggle inspector"],
      ["focusMode", "Focus mode"],
      ["moveTicket", "Move the ticket up or down"],
      [{ keys: "← / →" }, "Resize focused divider"],
      [{ keys: "Enter" }, "Reset focused divider"],
    ],
  },
  {
    title: "Create",
    rows: [
      ["composer", "Focus composer"],
      ["stop", "Stop active conversation"],
      ["sendLater", "Send after this turn"],
      [{ keys: "Enter / Shift+Enter" }, "Send message / insert a line break"],
      [{ keys: "Tab" }, "Choose a composer reference"],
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
  // A layout or modifier that types no Latin letter leaves only the physical key to go by.
  if (/^[a-z]$/i.test(typed)) return typed.toUpperCase() === key;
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
  for (const name of Object.keys(actions) as ShortcutName[]) {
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
