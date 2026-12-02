import type {
  ComposerSuggestionMatch,
  ComposerSuggestionTrigger,
} from "@earendil-works/elanor-react";
import type { SkillEntry, TicketRecord, TicketView, WorkspaceFile } from "@eevee/protocol";
import { fileChip, type MessageChip, skillChip, ticketChip } from "./composer-value.ts";

export type MentionScope = "all" | "files" | "tickets";

export function filterTicketMentions(
  tickets: readonly TicketView[] | undefined,
  query: string,
  scope: MentionScope,
): readonly TicketRecord[] {
  if (!tickets || scope === "files") return [];
  const needle = query.trim().toLowerCase();

  return tickets
    .map((item) => item.ticket)
    .filter((ticket) => {
      if (needle === "") return ticket.status === "draft" || ticket.status === "open";
      return `${ticket.id} ${ticket.title}`.toLowerCase().includes(needle);
    })
    .sort((a, b) => {
      const aActive = a.status === "draft" || a.status === "open" ? 0 : 1;
      const bActive = b.status === "draft" || b.status === "open" ? 0 : 1;
      return aActive - bActive || b.updatedAt - a.updatedAt;
    })
    .slice(0, 8);
}

export function filterAutocompleteSkills(
  skills: readonly SkillEntry[],
  query: string,
): SkillEntry[] {
  const enabled = skills.filter((skill) => skill.effectiveMode !== "disabled");
  const q = query.trim().toLowerCase();
  if (q === "") return enabled;

  const scored: { readonly skill: SkillEntry; readonly rank: number; readonly index: number }[] =
    [];
  for (let index = 0; index < enabled.length; index++) {
    const skill = enabled[index];
    if (!skill) continue;
    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    let rank: number | undefined;
    if (nameLower.startsWith(q)) rank = 0;
    else if (nameLower.includes(q)) rank = 1;
    else if (descLower.includes(q)) rank = 2;
    if (rank !== undefined) {
      scored.push({ skill, rank, index });
    }
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.map((item) => item.skill);
}

const MENTION_TRIGGERS: ReadonlyMap<string, MentionScope> = new Map([
  ["@", "all"],
  ["@file:", "files"],
  ["@files:", "files"],
  ["@ticket:", "tickets"],
  ["@tickets:", "tickets"],
]);
const SKILL_TRIGGER = "/";
const EXPLICIT_SKILL_TRIGGER = "/skill:";

export const SUGGESTION_TRIGGERS: readonly ComposerSuggestionTrigger[] = [
  ...[...MENTION_TRIGGERS.keys()].map((character) => ({ character })),
  { character: SKILL_TRIGGER },
  { character: EXPLICIT_SKILL_TRIGGER },
];

export type SuggestionTarget =
  | { readonly kind: "mention"; readonly scope: MentionScope; readonly query: string }
  | { readonly kind: "skill"; readonly explicit: boolean; readonly query: string };

export function suggestionTarget(match: ComposerSuggestionMatch): SuggestionTarget | undefined {
  const scope = MENTION_TRIGGERS.get(match.character);
  if (scope) return { kind: "mention", scope, query: match.query };
  if (match.character === EXPLICIT_SKILL_TRIGGER) {
    return { kind: "skill", explicit: true, query: match.query };
  }
  if (match.character === SKILL_TRIGGER) {
    return { kind: "skill", explicit: false, query: match.query };
  }
  return undefined;
}

export function searchesFiles(target: SuggestionTarget): boolean {
  return target.kind === "mention" && (target.scope === "all" || target.scope === "files");
}

export type SlashCommandName = "compact";

export type SuggestionItem =
  | { readonly kind: "command"; readonly key: string; readonly name: SlashCommandName }
  | { readonly kind: "skill"; readonly key: string; readonly skill: SkillEntry }
  | { readonly kind: "file"; readonly key: string; readonly file: WorkspaceFile }
  | { readonly kind: "ticket"; readonly key: string; readonly ticket: TicketRecord };

export function slashCommandItems(query: string): SuggestionItem[] {
  const q = query.trim().toLowerCase();
  const commands: readonly SlashCommandName[] = ["compact"];
  return commands
    .filter((name) => q === "" || name.startsWith(q))
    .map((name) => ({ kind: "command" as const, key: `cmd:${name}`, name }));
}

export function skillItems(skills: readonly SkillEntry[], query: string): SuggestionItem[] {
  return filterAutocompleteSkills(skills, query).map((skill) => ({
    kind: "skill",
    key: `skill:${skill.name}:${skill.path}`,
    skill,
  }));
}

export function mentionItems(
  files: readonly WorkspaceFile[],
  tickets: readonly TicketView[] | undefined,
  query: string,
  scope: MentionScope,
): SuggestionItem[] {
  const matchedTickets = filterTicketMentions(tickets, query, scope);
  return [
    ...files.map((file) => ({
      kind: "file" as const,
      key: `file:${file.workspace}:${file.path}`,
      file,
    })),
    ...matchedTickets.map((ticket) => ({
      kind: "ticket" as const,
      key: `ticket:${ticket.id}`,
      ticket,
    })),
  ];
}

export function chipForItem(item: Exclude<SuggestionItem, { kind: "command" }>): MessageChip {
  switch (item.kind) {
    case "skill":
      return skillChip(item.skill);
    case "file":
      return fileChip(item.file);
    case "ticket":
      return ticketChip(item.ticket);
  }
}

function normalizeFileNeedle(query: string): string {
  return query
    .trim()
    .toLowerCase()
    .replace(/^[./\\]+/, "")
    .replaceAll("\\", "/");
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack.charCodeAt(hi) === needle.charCodeAt(ni)) ni += 1;
  }
  return ni === needle.length;
}

function fileMatchRank(lowerName: string, lowerLabel: string, needle: string): number | undefined {
  if (needle === "") return 1;
  if (lowerName.startsWith(needle)) return 0;
  if (lowerName.includes(needle)) return 1;
  if (lowerLabel.includes(needle)) return 2;
  if (needle.length >= 2) {
    if (needle.includes(" ")) {
      const tokens = needle.split(/\s+/).filter(Boolean);
      return tokens.length > 0 && tokens.every((tok) => lowerLabel.includes(tok)) ? 3 : undefined;
    }
    if (isSubsequence(needle, lowerName)) return 3;
    if (isSubsequence(needle, lowerLabel)) return 4;
  }
  return undefined;
}

function pathDepth(relPath: string): number {
  let depth = 0;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath.charCodeAt(i) === 47) depth += 1;
  }
  return depth;
}

export function filterWorkspaceFiles(
  files: readonly WorkspaceFile[],
  query: string,
  limit = 24,
): WorkspaceFile[] {
  const needle = normalizeFileNeedle(query);
  const scored: { readonly file: WorkspaceFile; readonly rank: number; readonly depth: number }[] =
    [];
  for (const file of files) {
    const rank = fileMatchRank(file.name.toLowerCase(), file.label.toLowerCase(), needle);
    if (rank === undefined) continue;
    scored.push({ file, rank, depth: pathDepth(file.path) });
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.depth - b.depth ||
      a.file.name.length - b.file.name.length ||
      a.file.label.localeCompare(b.file.label),
  );
  return scored.slice(0, limit).map((item) => item.file);
}

export function compactMiddlePath(dir: string, maxChars = 34): string {
  if (dir.length <= maxChars) return dir;
  const parts = dir.split("/").filter(Boolean);
  if (parts.length <= 1) {
    const head = Math.max(4, Math.floor((maxChars - 1) * 0.45));
    const tail = Math.max(4, maxChars - 1 - head);
    return `${dir.slice(0, head)}…${dir.slice(-tail)}`;
  }
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  const suffix: string[] = [last];
  let used = first.length + 3 + last.length;
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    const seg = parts[i] ?? "";
    if (used + seg.length + 1 > maxChars) break;
    suffix.unshift(seg);
    used += seg.length + 1;
  }
  const joined = `${first}/…/${suffix.join("/")}`;
  if (joined.length <= maxChars) return joined;
  const tailOnly = `…/${suffix.join("/")}`;
  if (tailOnly.length <= maxChars) return tailOnly;
  return `…${last.slice(-(maxChars - 1))}`;
}

export type HighlightSegment = {
  readonly start: number;
  readonly text: string;
  readonly match: boolean;
};

export function highlightMatchSegments(text: string, query: string): readonly HighlightSegment[] {
  const needle = normalizeFileNeedle(query);
  if (needle === "" || text === "") return [{ start: 0, text, match: false }];

  const lower = text.toLowerCase();
  const mask = new Uint8Array(text.length);
  const tokens = needle.includes(" ") ? needle.split(/\s+/).filter(Boolean) : [needle];

  let anyHit = false;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx !== -1) {
      anyHit = true;
      for (let i = idx; i < idx + token.length; i += 1) mask[i] = 1;
    }
  }

  if (!anyHit && tokens.length === 1 && needle.length >= 2) {
    const positions: number[] = [];
    let ni = 0;
    for (let hi = 0; hi < lower.length && ni < needle.length; hi += 1) {
      if (lower.charCodeAt(hi) === needle.charCodeAt(ni)) {
        positions.push(hi);
        ni += 1;
      }
    }
    if (ni === needle.length) {
      anyHit = true;
      for (const pos of positions) mask[pos] = 1;
    }
  }

  if (!anyHit) return [{ start: 0, text, match: false }];

  const out: HighlightSegment[] = [];
  let start = 0;
  let currentMatch = mask[0] === 1;
  for (let i = 1; i <= text.length; i += 1) {
    const nextMatch = i < text.length ? mask[i] === 1 : !currentMatch;
    if (i === text.length || nextMatch !== currentMatch) {
      out.push({ start, text: text.slice(start, i), match: currentMatch });
      start = i;
      currentMatch = nextMatch;
    }
  }
  return out;
}

export type FileIconTone = "code" | "doc" | "config" | "style" | "media" | "default";

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "zig",
  "lua",
  "sql",
  "vue",
  "svelte",
]);
const DOC_EXTS = new Set(["md", "mdx", "txt", "rst", "adoc", "pdf"]);
const CONFIG_EXTS = new Set(["json", "jsonc", "yaml", "yml", "toml", "ini", "env", "lock", "xml"]);
const STYLE_EXTS = new Set(["css", "scss", "sass", "less", "html", "htm", "svg"]);
const MEDIA_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);

export function fileIconTone(fileName: string): FileIconTone {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return "default";
  const ext = fileName.slice(dot + 1).toLowerCase();
  if (CODE_EXTS.has(ext)) return "code";
  if (DOC_EXTS.has(ext)) return "doc";
  if (CONFIG_EXTS.has(ext)) return "config";
  if (STYLE_EXTS.has(ext)) return "style";
  if (MEDIA_EXTS.has(ext)) return "media";
  return "default";
}
