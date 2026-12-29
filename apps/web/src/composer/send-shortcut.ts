export type SendShortcut = "enter" | "mod_enter";
const key = "eevee:send-shortcut";

export function readSendShortcut(): SendShortcut {
  try {
    return localStorage.getItem(key) === "mod_enter" ? "mod_enter" : "enter";
  } catch {
    return "enter";
  }
}

export function writeSendShortcut(value: SendShortcut): void {
  localStorage.setItem(key, value);
}
