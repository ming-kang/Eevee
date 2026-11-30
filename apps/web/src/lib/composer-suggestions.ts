import type {
  ComposerSuggestionMatch,
  ComposerSuggestionTrigger,
} from "@earendil-works/elanor-react";
import type {
  BoardViewPayload,
  PromptTemplate,
  SkillEntry,
  TicketRecordPayload,
  WorkerBoardItemPayload,
  WorkspaceFile,
} from "@eevee/protocol";
import { fileChip, type MessageChip, skillChip, ticketChip, workerChip } from "./composer-value.ts";
import { filterBoardMentions, type MentionScope } from "./mention-autocomplete.ts";
import { filterAutocompleteSkills } from "./skill-autocomplete.ts";

const MENTION_TRIGGERS: ReadonlyMap<string, MentionScope> = new Map([
  ["@", "all"],
  ["@file:", "files"],
  ["@files:", "files"],
  ["@worker:", "workers"],
  ["@workers:", "workers"],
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

export type SlashCommandName = "compact" | "clear";

export type SuggestionItem =
  | { readonly kind: "command"; readonly key: string; readonly name: SlashCommandName }
  | { readonly kind: "template"; readonly key: string; readonly template: PromptTemplate }
  | { readonly kind: "skill"; readonly key: string; readonly skill: SkillEntry }
  | { readonly kind: "file"; readonly key: string; readonly file: WorkspaceFile }
  | { readonly kind: "worker"; readonly key: string; readonly worker: WorkerBoardItemPayload }
  | { readonly kind: "ticket"; readonly key: string; readonly ticket: TicketRecordPayload };

export function slashCommandItems(query: string, isRouter: boolean): SuggestionItem[] {
  const q = query.trim().toLowerCase();
  const commands: readonly SlashCommandName[] = isRouter ? ["compact", "clear"] : ["compact"];
  return commands
    .filter((name) => q === "" || name.startsWith(q))
    .map((name) => ({ kind: "command" as const, key: `cmd:${name}`, name }));
}

export function promptTemplateItems(
  templates: readonly PromptTemplate[],
  query: string,
): SuggestionItem[] {
  const q = query.trim().toLowerCase();
  return templates
    .filter(
      (tpl) =>
        q === "" || tpl.name.toLowerCase().includes(q) || tpl.content.toLowerCase().includes(q),
    )
    .map((template) => ({
      kind: "template" as const,
      key: `tpl:${template.name}`,
      template,
    }));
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
  board: BoardViewPayload | undefined,
  query: string,
  scope: MentionScope,
): SuggestionItem[] {
  const { workers, tickets } = filterBoardMentions(board, query, scope);
  return [
    ...files.map((file) => ({
      kind: "file" as const,
      key: `file:${file.workspace}:${file.path}`,
      file,
    })),
    ...workers.map((worker) => ({ kind: "worker" as const, key: `worker:${worker.id}`, worker })),
    ...tickets.map((ticket) => ({ kind: "ticket" as const, key: `ticket:${ticket.id}`, ticket })),
  ];
}

export function chipForItem(
  item: Exclude<SuggestionItem, { kind: "command" } | { kind: "template" }>,
): MessageChip {
  switch (item.kind) {
    case "skill":
      return skillChip(item.skill);
    case "file":
      return fileChip(item.file);
    case "worker":
      return workerChip(item.worker);
    case "ticket":
      return ticketChip(item.ticket);
  }
}
