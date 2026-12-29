import { readSendShortcut } from "../composer/send-shortcut.ts";
import { useLocale } from "../i18n.ts";
import { Dialog } from "../ui/index.ts";
import { labels } from "./labels.ts";
import { bindings, keyLabel } from "./shortcuts.ts";

export function ShortcutHelp({ inProject, close }: { inProject: boolean; close: () => void }) {
  const t = labels[useLocale()];
  const modifier = readSendShortcut() === "mod_enter" || matchMedia("(pointer: coarse)").matches;
  const rows = [
    [t.commands, `${bindings.commands} / Mod+Shift+P`],
    ...(inProject
      ? [
          [t.quickOpen, bindings.quickOpen],
          [t.find, bindings.find],
          [t.files, `Alt+1 / ${bindings.files}`],
          [t.board, bindings.board],
          [t.composer, `${bindings.composer} / Mod+I`],
          [t.sidebar, bindings.sidebar],
          [t.chat, bindings.chat],
          [t.send, modifier ? "Mod+Enter" : "Enter"],
          [t.newline, modifier ? "Enter / Shift+Enter" : "Shift+Enter"],
          [t.stop, "Mod+Shift+Backspace"],
        ]
      : []),
    [t.settings, bindings.settings],
    [t.help, bindings.help],
    [t.focus, "Tab / Shift+Tab"],
    [t.close, "Esc"],
  ];
  return (
    <Dialog open className="go-help" title={t.help} onClose={close} width="sm">
      <dl>
        {rows.map(([label, keys]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <kbd>{keyLabel(keys ?? "")}</kbd>
            </dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
