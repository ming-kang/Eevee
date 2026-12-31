import {
  formatEeveeRef,
  type MessageAttachment,
  type ProjectId,
  type WorkspaceFile,
  workspaceBaseName,
} from "@eevee/protocol";
import { canonicalHashKey, formatHash, parseHash, type RouteState } from "../route.ts";

export type Completion = {
  kind: "ticket" | "file" | "command";
  label: string;
  hint: string;
  insert: string;
  attachment?: MessageAttachment;
};
export type Trigger = { kind: "mention" | "slash"; query: string; start: number; end: number };

export function triggerAt(text: string, cursor: number): Trigger | undefined {
  const before = text.slice(0, cursor);
  const slash = /^[/／]([^\s/]*)$/.exec(before);
  if (slash)
    return {
      kind: "slash",
      query: slash[1] ?? "",
      start: 0,
      end: cursor + (/^\S*/.exec(text.slice(cursor))?.[0].length ?? 0),
    };
  const query = /(?:^|[\s\p{Script=Han}，。；：、])[@＠]([^\s@＠]*)$/u.exec(before)?.[1];
  if (query === undefined) return;
  const tail = /^[\w.\-/]*/.exec(text.slice(cursor))?.[0] ?? "";
  return { kind: "mention", query, start: cursor - query.length - 1, end: cursor + tail.length };
}

export function insertCompletion(text: string, token: Trigger, choice: Completion) {
  const before = text.slice(0, token.start);
  const suffix = text.slice(token.end);
  const prefix = before + choice.insert;
  const after = !choice.insert || /^\s/.test(suffix) ? suffix : ` ${suffix}`;
  return { text: prefix + after, cursor: prefix.length + Number(after.startsWith(" ")) };
}

export function fileChoices(
  files: readonly WorkspaceFile[],
  roots: readonly { path: string }[] = [],
): Completion[] {
  return files.map(({ label, path, name, workspace, mimeType, size }) => {
    const prefix = label.slice(0, -path.length - 1);
    const ambiguous =
      prefix && roots.filter((root) => workspaceBaseName(root.path) === prefix).length > 1;
    return {
      kind: "file",
      label: name,
      hint: ambiguous ? `${workspace} · ${label}` : label,
      insert: "",
      attachment: { kind: "workspace", workspace, path, name, mimeType, size },
    };
  });
}

export function completionTabEnter(
  input: { tab: boolean; repeat: boolean; newline: boolean },
  state: { hasChoice: boolean; loading: boolean },
): "pass" | "pick" | "swallow" | "close" {
  if (!state.hasChoice) {
    if (!input.tab && state.loading && !input.newline) return "close";
    return "pass";
  }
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
