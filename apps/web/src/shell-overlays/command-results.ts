import {
  isHistoryMessage,
  type ProjectId,
  type ProjectSummary,
  type RouterQuestion,
  TicketId,
  type TicketSummary,
  type TreeRow,
  ticketSearchId,
  type WorkspaceFile,
} from "@eevee/protocol";
import type { WorkbenchAction } from "../lib/workbench-actions.ts";
import { rootLabels, type WorkspaceRoot } from "../lib/workspace-labels.ts";
import type { ProjectRoute, RouteState } from "../route.ts";
import type { ThemePreference, ThemePreset } from "../store/settings-store.ts";
import { localDay, snippet, termsOf } from "../surfaces/history/history.ts";
import { type Labels, labels } from "./labels.ts";
import type { Shortcut } from "./shortcuts.ts";

export type PaletteMode = "commands" | "quick-open";
export type Operation =
  | { kind: "go"; route: RouteState }
  | { kind: "project"; projectId: ProjectId }
  | { kind: "run"; action: WorkbenchAction }
  | { kind: "scheme"; value: ThemePreference }
  | { kind: "preset"; value: ThemePreset }
  | { kind: "language" | "help" };

export type FileResultDetail = {
  name: string;
  line?: string;
  rootLabel?: string;
  dir: string;
  segments: string[];
  keySegments: boolean[];
};

export type CommandResult = {
  id: string;
  label: string;
  detail?: string;
  file?: FileResultDetail;
  group?: "recent" | "tickets" | "projects" | "messages";
  aliases?: readonly string[];
  shortcut?: Shortcut;
  keywords?: string;
  operation: Operation;
};

type Ticket = Pick<TicketSummary, "id" | "title" | "closedAt" | "updatedAt" | "activity">;
type FileItem = Pick<WorkspaceFile, "name" | "path" | "dir" | "workspace" | "label">;
export type CommandContext = {
  route: RouteState;
  mode: PaletteMode;
  scheme: "dark" | "light";
  projects: readonly Pick<ProjectSummary, "id" | "title">[];
  tickets?: readonly Ticket[];
  questions?: readonly Pick<RouterQuestion, "id" | "status" | "ticketId">[];
  found?: readonly Ticket[];
  messages?: readonly TreeRow[];
  files?: readonly FileItem[];
  openFiles?: readonly ProjectRoute[];
  roots?: readonly WorkspaceRoot[];
  reopenTitle?: string;
  recent?: readonly string[];
};

export function fileLocation(input: string) {
  const value = input.trim().replaceAll("\\", "/");
  const match = /^(.+?):([1-9]\d{0,8}(?:-[1-9]\d{0,8})?)(?::\d+)?$/.exec(value);
  if (!match?.[1] || /^[a-z]$/i.test(match[1])) return { path: value };
  return { path: match[1], line: match[2] };
}

export function ticketQuery(input: string) {
  return input.trim().replace(/^#(?=\d+$)/, "t-");
}

export function selectionIndex(items: readonly CommandResult[], id?: string, step = 0) {
  if (!items.length) return -1;
  const index = Math.max(
    0,
    items.findIndex((item) => item.id === id),
  );
  return (items.length + index + step) % items.length;
}

function wordScore(text: string, aliases: string, word: string): number {
  if (text === word) return 0;
  if (text.startsWith(word)) return 1;
  if (text.includes(word)) return 2;
  if (aliases.includes(word)) return 3;
  if (word.length < 3) return Infinity;
  let cursor = 0;
  for (const char of word) {
    const next = text.indexOf(char, cursor);
    if (next < 0) return Infinity;
    cursor = next + char.length;
  }
  return 4;
}

function rank(item: CommandResult, words: string[]) {
  if (item.aliases?.includes(words.join(" "))) return 0;
  const title = item.label.toLowerCase();
  const aliases =
    `${item.detail ?? ""} ${item.keywords ?? ""} ${item.aliases?.join(" ") ?? ""}`.toLowerCase();
  return words.reduce((score, word) => score + wordScore(title, aliases, word), 0);
}

const sectionAliases = {
  appearance: ["外观", "通用", "general", "appearance"],
  models: ["模型", "角色", "model", "models", "router model", "worker model"],
  providers: ["供应商", "提供商", "模型供应商", "provider", "providers", "api key", "oauth"],
  skills: ["技能", "skill", "skills"],
  mcp: ["mcp", "服务器", "服务", "server", "tools"],
  usage: ["用量", "成本", "费用", "token", "tokens", "usage", "cost"],
  project: ["项目设置", "工作区", "workspace", "project settings"],
  maintenance: ["维护", "诊断", "maintenance", "diagnostics"],
};
const generalAliases = {
  language: ["语言", "界面语言", "language", "locale"],
  theme: ["主题", "明暗", "配色", "theme", "color scheme"],
  "font-size": [
    "字号",
    "字体大小",
    "阅读字号",
    "font size",
    "font-size",
    "text size",
    "reading size",
  ],
  proxy: ["代理", "网络代理", "proxy", "http proxy", "https proxy", "network"],
  notifications: ["通知", "提醒", "桌面通知", "notification", "notifications", "alerts"],
};

function actions(
  { route, scheme, questions, reopenTitle, recent }: CommandContext,
  t: Labels,
  searching: boolean,
) {
  const { projectId } = route;
  const show = (id: string) => searching || recent?.includes(id);
  const list: CommandResult[] = [];
  function add(
    id: Exclude<keyof Labels, "sections" | "presets" | "general" | "fileCount">,
    operation: Operation,
    shortcut?: Shortcut,
    detail?: string,
  ) {
    list.push({
      id,
      operation,
      shortcut,
      detail,
      label: t[id],
      keywords: `${labels.en[id]} ${labels["zh-CN"][id]}`,
    });
  }
  const settings = (section: keyof Labels["sections"]): Operation => {
    const route = { view: "settings", projectId } as const;
    if (section === "providers")
      return { kind: "go", route: { ...route, section: "models", entry: section } };
    if (section === "usage")
      return { kind: "go", route: { ...route, section: "project", entry: section } };
    return { kind: "go", route: { ...route, section } };
  };
  if (projectId) {
    add("board", { kind: "go", route: { projectId, view: "board" } }, "board");
    add("history", { kind: "go", route: { projectId, view: "history" } });
    const next = questions?.find((question) => question.status === "pending");
    if (next) add("question", { kind: "go", route: { ...route, questionId: next.id } });
    add("tasks", { kind: "go", route: { projectId, view: "tasks" } });
  }
  add("settings", settings("appearance"), "settings");
  const toggle = scheme === "light" ? "dark" : "light";
  add(toggle, { kind: "scheme", value: toggle });
  if (projectId) {
    add("quickOpen", { kind: "run", action: "quick-open" }, "quickOpen");
    add("files", { kind: "run", action: "file-search" }, "files");
    add("composer", { kind: "run", action: "focus-composer" }, "composer");
    if (reopenTitle) add("reopen", { kind: "run", action: "reopen-tab" }, undefined, reopenTitle);
    if (show("sidebar")) add("sidebar", { kind: "run", action: "toggle-sidebar" }, "sidebar");
    if (show("chat")) add("chat", { kind: "run", action: "toggle-chat" }, "chat");
  }
  if (show("newProject") || !projectId) add("newProject", { kind: "run", action: "new-project" });
  add("help", { kind: "help" }, "help");
  if (show("system")) add("system", { kind: "scheme", value: "system" });
  if (show("language")) add("language", { kind: "language" });
  for (const section of Object.keys(t.sections) as (keyof Labels["sections"])[]) {
    const id = `settings:${section}`;
    if (!show(id) || (!projectId && (section === "project" || section === "usage"))) continue;
    list.push({
      id,
      label: t.sections[section],
      detail: t.settings,
      aliases: sectionAliases[section],
      operation: settings(section),
    });
  }
  for (const q of Object.keys(t.general) as (keyof Labels["general"])[]) {
    const id = `settings:appearance:${q}`;
    if (!show(id)) continue;
    list.push({
      id,
      label: t.general[q],
      detail: `${t.settings} · ${t.sections.appearance}`,
      aliases: generalAliases[q],
      operation: { kind: "go", route: { projectId, view: "settings", section: "appearance", q } },
    });
  }
  for (const value of Object.keys(t.presets) as ThemePreset[]) {
    const id = `preset:${value}`;
    if (!show(id)) continue;
    list.push({
      id,
      label: t.presets[value],
      detail: t.theme,
      keywords: `${value} ${labels["zh-CN"].presets[value]} theme 主题`,
      operation: { kind: "preset", value },
    });
  }
  return list;
}

function ticketItem(projectId: ProjectId, ticket: Ticket): CommandResult {
  return {
    id: ticket.id,
    label: ticket.title,
    detail: `#${TicketId.number(ticket.id)}`,
    keywords: ticket.id,
    group: "tickets",
    operation: { kind: "go", route: { view: "ticket", projectId, ticketId: ticket.id } },
  };
}

export function buildCommandResults(
  input: string,
  context: CommandContext,
  t: Labels,
): CommandResult[] {
  const query = input.trim().toLowerCase();
  const words = query.split(/\s+/);
  const {
    route: { projectId },
    mode,
    projects,
    tickets = [],
    files = [],
    recent = [],
  } = context;
  const ranked: { item: CommandResult; score: number }[] = [];
  const seen = new Set<string>();
  function include(item: CommandResult, score: number) {
    if (seen.has(item.id) || !Number.isFinite(score)) return;
    seen.add(item.id);
    ranked.push({ item, score });
  }
  if (mode === "commands") {
    for (const item of actions(context, t, !!query)) {
      const index = recent.indexOf(item.id);
      if (!query && index >= 0) include({ ...item, group: "recent" }, index - recent.length);
      else include(item, query ? rank(item, words) : 0);
    }
    if (projectId && !query) {
      const waiting = new Set(
        context.questions?.filter((item) => item.status === "pending").map((item) => item.ticketId),
      );
      const priority = (ticket: Ticket) =>
        waiting.has(ticket.id) ? 0 : ticket.activity === "running" ? 1 : 2;
      const active = tickets
        .filter((ticket) => ticket.closedAt === undefined)
        .sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
      for (const ticket of active.slice(0, 5)) include(ticketItem(projectId, ticket), 0);
    }
    if (projectId && query) {
      const exact = ticketSearchId(ticketQuery(query));
      const hits = new Set(context.found?.map((item) => item.id));
      const unique = new Map((context.found ?? []).map((ticket) => [ticket.id, ticket]));
      for (const ticket of tickets) unique.set(ticket.id, ticket);
      const matches = Array.from(unique.values(), (ticket) => {
        const item = ticketItem(projectId, ticket);
        const score =
          exact === item.id ? -1 : Math.min(rank(item, words), hits.has(ticket.id) ? 6 : Infinity);
        return { item, score };
      });
      for (const { item, score } of matches.sort((a, b) => a.score - b.score).slice(0, 8))
        include(item, score);
    }
    if (projectId && query && context.messages?.length) {
      const q = input.trim().slice(0, 256);
      const terms = termsOf(q);
      for (const row of context.messages.filter(isHistoryMessage).slice(0, 6)) {
        const label = snippet(row, terms, 72);
        if (!label) continue;
        const marked = row.marks.length > 0;
        const role = row.source === "user" ? t.user : "Router";
        const date = `${localDay(row.at).slice(5)} ${new Date(row.at).toTimeString().slice(0, 5)}`;
        include(
          {
            id: `${marked ? "marked" : "message"}:${row.entryId}`,
            label,
            group: "messages",
            detail: [marked && t.marked, role, date].filter(Boolean).join(" · "),
            operation: {
              kind: "go",
              route: {
                projectId,
                view: "history",
                mode: "dialogue",
                q,
                entry: String(row.entryId),
              },
            },
          },
          marked ? 2.5 : 3.5,
        );
      }
    }
    for (const project of projects) {
      if (project.id === projectId) continue;
      const item: CommandResult = {
        id: project.id,
        label: project.title,
        keywords: `${project.id} project 项目`,
        group: "projects",
        operation: { kind: "project", projectId: project.id },
      };
      include(item, query ? rank(item, words) : 0);
    }
  }
  if (projectId && (query || mode === "quick-open")) {
    const { path, line } = fileLocation(input);
    const fileWords = path.toLowerCase().split(/\s+/);
    const roots =
      context.roots && context.roots.length > 1
        ? rootLabels(context.roots, t.projectFiles)
        : undefined;
    const includeFile = (file: FileItem, tab?: ProjectRoute) => {
      const route: ProjectRoute =
        tab && !line ? tab : { view: "file", projectId, ws: file.workspace, path: file.path, line };
      const root = roots?.get(file.workspace);
      const directory = file.path.slice(0, Math.max(0, file.path.lastIndexOf("/")));
      const item: CommandResult = {
        id: `file:${file.workspace}:${file.path}`,
        label: line ? `${file.name}:${line}` : file.name,
        detail: root ? [root, directory].filter(Boolean).join(" · ") : file.dir,
        file: {
          name: file.name,
          line,
          rootLabel: roots?.get(file.workspace),
          dir: directory,
          segments: directory ? directory.split("/").filter(Boolean) : [],
          keySegments: [],
        },
        keywords: file.label,
        operation: { kind: "go", route },
      };
      const exact = file.path.toLowerCase() === path.toLowerCase();
      include(item, exact ? -1 : Math.min(rank(item, fileWords), tab ? Infinity : 5));
    };
    for (const tab of context.openFiles ?? []) {
      if (tab.projectId !== projectId || tab.view !== "file" || !tab.ws || !tab.path) continue;
      const slash = tab.path.lastIndexOf("/");
      includeFile(
        {
          workspace: tab.ws,
          path: tab.path,
          label: tab.path,
          name: tab.path.slice(slash + 1),
          dir: slash < 0 ? "" : tab.path.slice(0, slash),
        },
        tab,
      );
    }
    for (const file of files) includeFile(file);
  }
  const sorted = ranked.sort((a, b) => a.score - b.score).map(({ item }) => item);
  const fileItems = sorted.flatMap((item) => (item.file ? [item.file] : []));
  for (const file of fileItems) {
    const peers = fileItems.filter(
      (other) => other !== file && other.name === file.name && other.dir !== file.dir,
    );
    file.keySegments = file.segments.map((segment, index) =>
      peers.some((peer) => peer.segments[index] !== segment),
    );
  }
  return sorted;
}
