import {
  followsMessagePath,
  formatEeveeRef,
  formatWorkspaceMention,
  messageCodeReader,
  type ProjectId,
  type WorkspaceFile,
} from "@eevee/protocol";
import { rootLabels, type WorkspaceRoot } from "../lib/workspace-labels.ts";
import { canonicalHashKey, formatHash, parseHash, type RouteState } from "../route.ts";

export type Completion = {
  kind: "ticket" | "file" | "command" | "template" | "skill";
  label: string;
  hint: string;
  insert: string;
};
export type Trigger = { kind: "mention" | "slash"; query: string; start: number; end: number };

export function triggerAt(text: string, cursor: number): Trigger | undefined {
  const before = text.slice(0, cursor);
  const tail = text.slice(cursor);
  const match =
    /(?<=^|[\s\p{Script=Han}，。；：、！？（「【(])(?:[@＠]([^\s@＠"\x60，。；：、！？）」】,;:!?)]*)|[/／]((?:skill[:：])?[\p{L}\p{N}_-]*))$/u.exec(
      before,
    );
  if (!match || followsMessagePath(before, match.index) || messageCodeReader(before)(cursor))
    return;
  const start = match.index;
  const mention = match[1] !== undefined;
  if (mention && /^(?:work|ws-\d+)\//.test(match[1] ?? "")) return;
  if (!mention && /^[\w-]*(?:[/\\]|\.[\p{L}\p{N}_-])/u.test(tail)) return;
  return {
    kind: mention ? "mention" : "slash",
    query: match[1] ?? match[2]?.replace("：", ":") ?? "",
    start,
    end: cursor,
  };
}

export function insertCompletion(text: string, token: Trigger, choice: Completion) {
  const before = text.slice(0, token.start);
  const suffix = text.slice(token.end);
  const prefix = before + choice.insert;
  const after = /^\s/.test(suffix) ? suffix : ` ${suffix}`;
  return { text: prefix + after, cursor: prefix.length + Number(after.startsWith(" ")) };
}

export function fileChoices(
  files: readonly WorkspaceFile[],
  roots: readonly WorkspaceRoot[] = [],
  workLabel?: string,
): Completion[] {
  const names = rootLabels(roots, workLabel);
  return files.map(({ path, name, workspace }) => {
    const root = names.get(workspace) ?? workspace;
    const directory = path.slice(0, -name.length - 1);
    const ambiguous = Array.from(names.values()).filter((label) => label === root).length > 1;
    return {
      kind: "file",
      label: name,
      hint: [ambiguous ? workspace : root, directory].filter(Boolean).join("/"),
      insert: formatWorkspaceMention(workspace, path),
    };
  });
}

export function commandChoices(commands: Completion[], query: string, inline: boolean) {
  const needle = query.toLowerCase();
  const groups = new Map<Completion["kind"], Completion[]>();
  const rank = (c: Completion) => {
    const name = c.insert.slice(1).toLowerCase();
    const short = name.replace(/^skill:/, "");
    if (name === needle || short === needle) return 0;
    if (name.startsWith(needle) || short.startsWith(needle)) return 1;
    if (name.includes(needle)) return 2;
    return c.label.toLowerCase().includes(needle) ? 3 : 4;
  };
  for (const command of commands
    .filter((c) => (!inline || c.kind === "skill") && rank(c) < 4)
    .sort((a, b) => rank(a) - rank(b))) {
    const group = groups.get(command.kind) ?? [];
    group.push(command);
    groups.set(command.kind, group);
  }
  return Array.from(groups.values()).flat();
}

export function completionTabEnter(input: {
  tab: boolean;
  repeat: boolean;
  newline: boolean;
  hasChoice: boolean;
}): "pass" | "pick" | "swallow" | "close" {
  if (!input.hasChoice) return input.tab || input.newline ? "pass" : "close";
  return input.repeat ? "swallow" : "pick";
}

export function compactRequest(text: string) {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return;
  return match[1] ? { instructions: match[1] } : {};
}

function onlyKeys(route: RouteState, keys: readonly string[]) {
  return Object.keys(route).every((key) => keys.includes(key));
}

function entryNumber(entry: string | undefined): number | undefined {
  if (!entry || !/^[1-9]\d*$/.test(entry)) return;
  const value = Number(entry);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function quoteLinks(text: string, projectId: ProjectId, origin: string) {
  return text.replace(/https?:\/\/[^\s<>"'`]+/g, (link) => {
    try {
      const url = new URL(link);
      if (
        url.origin !== origin ||
        url.search ||
        url.username ||
        url.password ||
        !/^\/(?:index\.html)?$/.test(url.pathname) ||
        !url.hash.startsWith("#/")
      )
        return link;
      const route = parseHash(url.hash);
      if (canonicalHashKey(formatHash(route)) !== canonicalHashKey(url.hash)) return link;
      if (!route.projectId) return link;
      const scope = route.projectId !== projectId ? { projectId: route.projectId } : {};
      if (route.view === "ticket") {
        if (onlyKeys(route, ["view", "projectId", "ticketId"]))
          return formatEeveeRef({ kind: "ticket", ...scope, ticketId: route.ticketId });
        const entryId = entryNumber(route.entry);
        if (onlyKeys(route, ["view", "projectId", "ticketId", "workerId"]) && route.workerId)
          return formatEeveeRef({ kind: "worker", ...scope, workerId: route.workerId });
        if (
          entryId !== undefined &&
          route.workerId &&
          onlyKeys(route, ["view", "projectId", "ticketId", "workerId", "entry"])
        )
          return formatEeveeRef({
            kind: "message",
            ...scope,
            workerId: route.workerId,
            entryId,
          });
        return link;
      }
      if (route.view === "board") {
        const entryId = entryNumber(route.entry);
        if (entryId !== undefined && onlyKeys(route, ["view", "projectId", "entry"]))
          return formatEeveeRef({ kind: "message", ...scope, entryId });
        return link;
      }
      if (route.view === "file" && route.ws && route.path !== undefined) {
        if (
          (route.mode !== undefined && route.mode !== "diff") ||
          (route.line !== undefined && route.section !== undefined) ||
          !onlyKeys(route, ["view", "projectId", "ws", "path", "line", "section", "mode"])
        )
          return link;
        const [start, end] = route.line?.split("-").map(Number) ?? [];
        return formatEeveeRef({
          kind: "file",
          ...scope,
          path: route.path,
          workspace: route.ws,
          start,
          end,
          heading: route.section,
          diff: route.mode === "diff" ? true : undefined,
        });
      }
    } catch {}
    return link;
  });
}
