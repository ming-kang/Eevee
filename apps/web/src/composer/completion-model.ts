import {
  formatEeveeRef,
  type MessageAttachment,
  type ProjectId,
  TicketId,
  WorkerId,
  type WorkspaceFile,
  workspaceBaseName,
} from "@eevee/protocol";
import { parseHash } from "../route.ts";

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
  const gap = choice.kind === "file" && choice.insert && /\S$/.test(before) ? " " : "";
  const prefix = before + gap + choice.insert;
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
    const structured =
      ambiguous ||
      label.includes('"') ||
      files.some((f) => f.workspace !== workspace && f.label === label);
    const quoted =
      /[\s@]|[.,;:!?)\]]$|^files?:/i.test(label) || TicketId.is(label) || WorkerId.is(label);
    return {
      kind: "file",
      label: name,
      hint: structured ? `${workspace} · ${label}` : label,
      insert: structured ? "" : quoted ? `@"${label}"` : `@${label}`,
      ...(structured && {
        attachment: { kind: "workspace", workspace, path, name, mimeType, size },
      }),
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

export function quoteLinks(text: string, projectId: ProjectId, origin: string) {
  return text.replace(/https?:\/\/[^\s<>"'`]+/g, (link) => {
    try {
      const url = new URL(link);
      if (url.origin !== origin || !url.hash.startsWith("#/p/")) return link;
      const route = parseHash(url.hash);
      const params = new URLSearchParams(url.hash.split("?")[1]);
      if (
        !route.projectId ||
        route.revision ||
        params.has("task") ||
        params.has("page") ||
        params.has("section") ||
        params.has("question") ||
        route.view === "tasks" ||
        (params.has("worker") && !route.workerId)
      )
        return link;
      const scope = route.projectId !== projectId ? { projectId: route.projectId } : {};
      if (route.entry) {
        const entryId = Number(route.entry.replace(/^m-/, ""));
        if (!Number.isSafeInteger(entryId) || entryId < 1) return link;
        return formatEeveeRef({ kind: "message", ...scope, workerId: route.workerId, entryId });
      }
      if (route.workerId)
        return formatEeveeRef({ kind: "worker", ...scope, workerId: route.workerId });
      if (route.view === "ticket")
        return formatEeveeRef({ kind: "ticket", ...scope, ticketId: route.ticketId });
      if (route.view === "file" && route.path && !scope.projectId) {
        const [start, end] = route.line?.split("-").map(Number) ?? [];
        return formatEeveeRef({
          kind: "file",
          path: route.path,
          workspace: route.ws,
          start,
          end,
          diff: route.mode === "diff" ? true : undefined,
        });
      }
    } catch {}
    return link;
  });
}
