import {
  isClosedTicket,
  isWaitingTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import type { ReactNode } from "react";
import type { Translate } from "./i18n-core.ts";
import type { SettingsSection } from "./settings.tsx";

export type Command = {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  icon?: ReactNode;
  keys?: string;
  detail?: string;
  searchOnly?: boolean;
  ticketId?: TicketId;
  run: () => void;
};

export function commandGroups<T extends Pick<Command, "group">>(commands: readonly T[]) {
  const groups: { group: string; items: { item: T; row: number }[] }[] = [];
  for (const [row, item] of commands.entries()) {
    const last = groups.at(-1);
    if (last?.group === item.group) last.items.push({ item, row });
    else groups.push({ group: item.group, items: [{ item, row }] });
  }
  return groups;
}

const apple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

export function shortcutLabel(keys: string, mac = apple) {
  if (!mac) return keys.replaceAll("Mod+", "Ctrl+");
  return keys.replaceAll("Mod+", "⌘").replaceAll("Alt+", "⌥").replaceAll("Shift+", "⇧");
}

export function shortcutHint(label: string, keys: string) {
  return `${label} · ${shortcutLabel(keys)}`;
}

const LISTED_TICKETS = 5;

export function ticketCommands(
  tickets: readonly TicketSummary[],
  waiting: ReadonlySet<TicketId>,
  command: (ticket: TicketSummary) => Command,
): Command[] {
  const rank = (ticket: TicketSummary) =>
    waiting.has(ticket.id) ? 0 : isWaitingTicket(ticket) ? 1 : isClosedTicket(ticket) ? 3 : 2;
  return tickets
    .toSorted((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)
    .map((ticket, index) => ({ ...command(ticket), searchOnly: index >= LISTED_TICKETS }));
}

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
      ["general", "settings-general", "Open settings", "general settings"],
      ["providers", "settings-providers", "Open provider settings", "providers api key oauth"],
      ["models", "settings-models", "Open model settings", "models router worker"],
      ["models", "settings-profiles", "Open profile settings", "profiles worker custom profile"],
      ["mcp", "settings-mcp", "Open MCP settings", "mcp servers tools"],
      ["skills", "settings-skills", "Open skills settings", "skills"],
      ["usage", "settings-usage", "Open usage settings", "usage tokens cost"],
    ] as const
  ).map(([tab, id, label, keywords]) => ({
    id,
    group: t("Settings"),
    label: t(label),
    keys: id === "settings-general" ? "Mod+," : undefined,
    keywords: `${label} ${keywords}`,
    run: () => open(tab),
  }));
}
