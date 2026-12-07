import { Search } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { filterCommands } from "./command-palette.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import type { SettingsSection } from "./settings.tsx";
import { ToastHost } from "./toast.tsx";
import { Dialog } from "./ui.tsx";

export type Command = {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  icon?: ReactNode;
  keys?: string;
  run: () => void;
};

export function compactConversationCommand(t: Translate, run: () => void): Command {
  return {
    id: "compact-conversation",
    group: t("Router"),
    label: t("Compact conversation"),
    keywords: "compact conversation context",
    run,
  };
}

export function settingsCommands(t: Translate, open: (tab: SettingsSection) => void): Command[] {
  return (
    [
      ["appearance", "Open settings"],
      ["providers", "Open provider settings"],
      ["models", "Open model settings"],
    ] as const
  ).map(([tab, label]) => ({
    id: `settings-${tab}`,
    group: t("Settings"),
    label: t(label),
    keywords: label,
    run: () => open(tab),
  }));
}

export function CommandPalette({ items, close }: { items: readonly Command[]; close: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const filtered = filterCommands(items, query);
  const selected = Math.min(index, filtered.length - 1);
  const scrollSelected = useRef(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when keyboard selection changes.
  useEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function choose(item: Command | undefined) {
    if (!item) return;
    close();
    item.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      choose(filtered[selected]);
    } else if (filtered.length > 1 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      scrollSelected.current = true;
      setIndex(
        (selected + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length,
      );
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal command-palette"
      aria-label={t("Command palette")}
      onCancel={close}
      onKeyDown={onKeyDown}
    >
      <div className="palette-input">
        <Search aria-hidden="true" />
        <input
          name="commandSearch"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
          aria-label={t("Search commands")}
          placeholder={t("Search projects or commands…")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results" role="listbox" id={listId} aria-label={t("Command palette")}>
        {!filtered.length && <p className="empty">{t("No matching commands.")}</p>}
        {filtered.map((item, row) => (
          <div key={item.id} role="presentation">
            {filtered[row - 1]?.group !== item.group && <h3>{item.group}</h3>}
            <button
              ref={row === selected ? activeRow : undefined}
              type="button"
              role="option"
              className="row"
              tabIndex={-1}
              id={`${listId}-${row}`}
              aria-selected={row === selected}
              onMouseMove={() => setIndex(row)}
              onClick={() => choose(item)}
            >
              {item.icon}
              <span className="grow truncate">{item.label}</span>
              {item.keys && <kbd>{item.keys}</kbd>}
            </button>
          </div>
        ))}
      </div>
      <ToastHost inDialog />
    </dialog>
  );
}

const shortcutGroups: ReadonlyArray<{
  title: LocaleKey;
  rows: ReadonlyArray<readonly [string, LocaleKey]>;
}> = [
  {
    title: "Navigate",
    rows: [
      ["Mod+K", "Open command palette"],
      ["?", "Keyboard shortcuts"],
      ["Mod+F", "Find in conversation"],
      ["↑ / ↓", "Navigate results or references"],
      ["Esc", "Close dialog, Find, or drawer"],
    ],
  },
  {
    title: "Layout",
    rows: [
      ["Mod+B", "Toggle sidebar"],
      ["Mod+Alt+B", "Toggle inspector"],
      ["← / →", "Resize focused divider"],
      ["Enter", "Reset focused divider"],
    ],
  },
  {
    title: "Create",
    rows: [
      ["Enter / Shift+Enter", "Send message / insert a line break"],
      ["Tab", "Choose a composer reference"],
      ["Mod+S", "Save note"],
    ],
  },
];

export function ShortcutsDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog title={t("Keyboard shortcuts")} onClose={close} className="shortcut-sheet">
      {shortcutGroups.map(({ title, rows }) => (
        <section key={title}>
          <h3>{t(title)}</h3>
          <dl>
            {rows.map(([keys, label]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd>
                  <kbd>{keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}
