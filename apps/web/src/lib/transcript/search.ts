import { marked } from "marked";
import { slugifyHeading } from "../markdown-utils.ts";
import type { DisplayItem, FindMatch, OutlineEntry, OutlineSection } from "./types.ts";

function extractReplyHeadings(text: string, assistantKey: string): OutlineSection[] {
  const prefix = assistantKey.replace(/[^a-zA-Z0-9_-]/g, "-");
  const tokens = marked.lexer(text, { gfm: true, breaks: false });
  const sections: OutlineSection[] = [];
  let headingCounter = 0;
  for (const token of tokens) {
    if (token.type !== "heading") continue;
    const idx = headingCounter++;
    if (token.depth <= 3) {
      sections.push({
        id: `${prefix}-${slugifyHeading(token.text, idx)}`,
        depth: token.depth as 1 | 2 | 3,
        text: token.text.trim(),
      });
    }
  }
  return sections;
}

function classifyTurnWeight(totalChars: number): "sm" | "md" | "lg" {
  if (totalChars >= 1200) return "lg";
  if (totalChars >= 360) return "md";
  return "sm";
}

export function outlineEntries(items: readonly DisplayItem[]): OutlineEntry[] {
  const out: {
    key: string;
    text: string;
    reply?: string;
    at?: number;
    chars: number;
    sections?: OutlineSection[];
  }[] = [];
  let current:
    | {
        key: string;
        text: string;
        reply?: string;
        at?: number;
        chars: number;
        sections?: OutlineSection[];
      }
    | undefined;
  for (const item of items) {
    if (item.kind === "user") {
      const first = item.text.trim().split("\n", 1)[0]?.trim() ?? "";
      const text = first.length > 72 ? `${first.slice(0, 71)}…` : first;
      current = {
        key: item.key,
        text,
        chars: item.text.length,
        ...(item.at ? { at: item.at } : {}),
      };
      out.push(current);
      continue;
    }
    const assistantItem =
      item.kind === "assistant"
        ? item
        : item.kind === "worked"
          ? item.items.findLast(
              (c): c is Extract<DisplayItem, { kind: "assistant" }> => c.kind === "assistant",
            )
          : undefined;
    if (assistantItem && current) {
      current.chars += assistantItem.text.length;
      const flat = assistantItem.text.replace(/\s+/g, " ").trim();
      if (flat) current.reply = flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
      const sections = extractReplyHeadings(assistantItem.text, assistantItem.key);
      if (sections.length >= 2) {
        current.sections = sections;
      }
    }
  }
  return out.map(({ chars, ...entry }) => ({
    ...entry,
    weight: classifyTurnWeight(chars),
  }));
}

export function itemSearchText(item: DisplayItem): string {
  switch (item.kind) {
    case "user": {
      const fileNames = item.files?.map((f) => f.path ?? f.name).join(" ") ?? "";
      return fileNames ? `${fileNames}\n${item.text}` : item.text;
    }
    case "notice":
    case "thinking":
    case "assistant":
    case "reset":
      return item.text;
    case "compaction":
      return item.summary;
    case "bash":
      return `${item.command}\n${item.output}`;
    case "edit":
      return `${item.path}\n${item.diff.map((d) => d.text).join("\n")}`;
    case "dispatch":
      return item.actions
        .map(
          (a) =>
            `${a.verb} ${a.ticketId ?? ""} ${a.target ?? ""} ${a.promptText ?? ""} ${a.detail ?? ""}`,
        )
        .join("\n");
    case "tools":
      return item.steps.map((s) => `${s.name} ${s.label} ${s.outputText ?? ""}`).join("\n");
    case "worked":
      return item.items.map(itemSearchText).join("\n");
  }
}

export function findMatches(items: readonly DisplayItem[], query: string): FindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: FindMatch[] = [];
  for (const item of items) {
    const text = itemSearchText(item).toLowerCase();
    let hits = 0;
    let idx = text.indexOf(needle);
    while (idx !== -1) {
      hits += 1;
      idx = text.indexOf(needle, idx + needle.length);
    }
    if (hits > 0) matches.push({ key: item.key, hits });
  }
  return matches;
}
