import { formatEeveeRef, isWorkspaceKey, type WorkspaceKey } from "./eevee-links.ts";

export function formatWorkspaceMention(workspace: WorkspaceKey, path: string) {
  const escaped = path.replace(/[%@＠"`:\r\n]/gu, encodeURIComponent);
  const token = `${workspace}/${escaped}`;
  return escaped === path && /^[\p{L}\p{N}_./-]+[\p{L}\p{N}_-]$/u.test(token)
    ? `@${token}`
    : `@"${token}"`;
}

type WorkspaceMention = { start: number; end: number; workspace: WorkspaceKey; path: string };

const markers = /^ {0,3}(`{3,}|~{3,})[^\n]*|(?<!\\)`+|\n[ \t]*\n/gm;

export function messageCodeReader(text: string) {
  const markersInText = text.matchAll(markers);
  let next = markersInText.next();
  let fence: string | undefined;
  let ticks = 0;
  return (offset: number) => {
    while (!next.done && next.value.index < offset) {
      const [marker, run] = next.value;
      next = markersInText.next();
      if (fence) {
        if (run?.startsWith(fence) && marker.trim() === run) fence = undefined;
      } else if (run) {
        fence = run;
        ticks = 0;
      } else if (marker.startsWith("\n") || ticks === marker.length) ticks = 0;
      else if (!ticks) ticks = marker.length;
    }
    return !!fence || !!ticks;
  };
}

export function followsMessagePath(text: string, offset: number) {
  for (let i = offset - 1; i >= 0; i--) {
    const char = text[i];
    if (!char || /[\s@＠，。；：、！？（「【(]/u.test(char)) break;
    if (char === "/" || char === "\\") return true;
  }
  return false;
}

const mention =
  /(?<=^|[\s\p{Script=Han}，。；：、！？（「【(])[@＠](?:"([^"]+)"|((?:ws-\d+|work)\/[^\s@＠]*|[^\s@]+))/gu;

export function* fileMentionTokens(text: string): Generator<WorkspaceMention | string> {
  if (!/[@＠]/u.test(text)) return;
  const inCode = messageCodeReader(text);
  for (const match of text.matchAll(mention)) {
    const [token, quoted, bare] = match;
    const raw = quoted ?? bare;
    if (!raw) continue;
    if (!quoted && /^"(?:ws-\d+|work)\//.test(raw)) continue;
    const slash = raw.indexOf("/");
    const workspace = raw.slice(0, slash);
    const start = match.index;
    if (slash < 0 || !/^(?:work|ws-\d+)$/.test(workspace)) {
      if (token[0] === "@" && (!start || /\s/.test(text[start - 1] ?? ""))) yield token.slice(1);
      continue;
    }
    if (!isWorkspaceKey(workspace) || inCode(start) || followsMessagePath(text, start)) continue;
    let length = raw.length;
    if (!quoted) {
      const punctuation = raw.search(/[，。；：、！？）」】]/u);
      if (punctuation >= 0) length = punctuation;
      while (/[.,;:!?)\]]/.test(raw[length - 1] ?? "")) length--;
    }
    const segment = raw.slice(0, length);
    let path: string;
    try {
      path = decodeURIComponent(segment.slice(slash + 1));
      if (!path) continue;
      formatEeveeRef({ kind: "file", workspace, path });
    } catch {
      continue;
    }
    const end = start + (quoted ? token.length : segment.length + 1);
    if (formatWorkspaceMention(workspace, path).slice(1) !== token.slice(1, end - start)) continue;
    yield { start, end, workspace, path };
  }
}

export function workspaceMentions(text: string): WorkspaceMention[] {
  return Array.from(fileMentionTokens(text)).filter((item) => typeof item !== "string");
}
