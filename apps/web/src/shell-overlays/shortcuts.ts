export const bindings = {
  commands: "Mod+K",
  quickOpen: "Mod+P",
  settings: "Mod+,",
  find: "Mod+F",
  files: "Mod+Shift+E",
  composer: "Alt+3",
  board: "Alt+2",
  sidebar: "Mod+B",
  chat: "Mod+Alt+B",
  help: "?",
} as const;

export type Shortcut = keyof typeof bindings;

export function keyLabel(keys: string, apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform)) {
  return apple
    ? keys.replaceAll("Mod+", "⌘").replaceAll("Alt+", "⌥").replaceAll("Shift+", "⇧")
    : keys.replaceAll("Mod+", "Ctrl+");
}

type Keystroke = Pick<
  KeyboardEvent,
  | "key"
  | "code"
  | "shiftKey"
  | "altKey"
  | "metaKey"
  | "ctrlKey"
  | "isComposing"
  | "keyCode"
  | "defaultPrevented"
  | "repeat"
>;

export function shortcutFor(
  event: Keystroke,
  typing: boolean,
  modal: boolean,
): Shortcut | undefined {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (mod && !event.altKey) {
    if ((!event.shiftKey && key === "k") || (event.shiftKey && key === "p")) return "commands";
    if (!event.shiftKey && key === "p") return "quickOpen";
  }
  if (modal) return;
  if (mod && !event.altKey && !event.shiftKey && key === "f") return "find";
  if (typing) return;
  if (!mod && !event.altKey && key === "?") return "help";
  if (event.altKey && !event.shiftKey && !mod) {
    if (event.code === "Digit1") return "files";
    if (event.code === "Digit2") return "board";
    if (event.code === "Digit3") return "composer";
  }
  if (!mod) return;
  if (!event.shiftKey && key === "b") return event.altKey ? "chat" : "sidebar";
  if (event.altKey) return;
  if (event.shiftKey && key === "e") return "files";
  if (event.shiftKey) return;
  if (key === ",") return "settings";
  if (key === "i") return "composer";
}
