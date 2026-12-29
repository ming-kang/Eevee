import type { JsonObject } from "@earendil-works/pi-ai";
import type { TreeToolSummary } from "@eevee/protocol";
import { boundary } from "./text.ts";

const PREVIEW_CHARS = 140;
const PRIORITY_KEYS = [
  "action",
  "path",
  "command",
  "pattern",
  "query",
  "ticketId",
  "taskId",
  "url",
] as const;

export function activityText(text: string, limit = 32768): string {
  const clipped = text.slice(0, boundary(text, Math.min(text.length, limit)));
  return clipped
    .replace(
      /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi,
      "[REDACTED]",
    )
    .split(/\r?\n/)
    .map((line) =>
      /(?:authorization|cookie|api[-_]?key|password|passwd|secret|token|credential)["']?\s*[:=]|--(?:password|token|api-key|secret)\s|(?:basic|bearer)\s+[a-z0-9+/_.=-]{8,}|:\/\/[^\s/]+@|\bsk-[a-z0-9_-]{16,}|-----BEGIN .*PRIVATE KEY/i.test(
        line,
      )
        ? "[REDACTED]"
        : line,
    )
    .join("\n");
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? activityText(value.trim()) : undefined;
}

function inline(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= PREVIEW_CHARS
    ? single
    : `${single.slice(0, boundary(single, PREVIEW_CHARS - 1))}…`;
}

export function summarizeToolCall({
  id,
  name,
  arguments: args,
}: {
  id: string;
  name: string;
  arguments: JsonObject;
}): { tool: TreeToolSummary; searchText: string } {
  const search = new Set<string>();
  const path = stringArg(args, "path");
  let parts: string[];
  let values: (string | undefined)[];
  if (name === "read" || name === "edit" || name === "write" || name === "ls") {
    const offset = args.offset;
    const limit = args.limit;
    const range =
      name === "read" && typeof offset === "number"
        ? `:${offset}${typeof limit === "number" ? `+${limit}` : ""}`
        : "";
    parts = path ? [`${path}${range}`] : [];
    values = [path];
  } else if (name === "worker") {
    const action = stringArg(args, "action");
    values = [action, stringArg(args, "workerId"), stringArg(args, "ticketId")];
    if (action === "send") values.push(stringArg(args, "message"));
    if (action === "start") values.push(stringArg(args, "title"), stringArg(args, "prompt"));
    parts = values.filter((value): value is string => Boolean(value));
  } else if (name === "bash" || name === "powershell") {
    const command = stringArg(args, "command");
    parts = command ? [command] : [];
    values = [command];
  } else if (name === "grep" || name === "find" || name === "glob") {
    const pattern = stringArg(args, "pattern");
    parts = [pattern, path && `in ${path}`].filter((part): part is string => Boolean(part));
    values = [pattern, path];
  } else {
    values = PRIORITY_KEYS.map((key) => stringArg(args, key));
    parts = values
      .flatMap((value, index) =>
        value
          ? [
              index === 0 || PRIORITY_KEYS[index] === "path"
                ? value
                : `${PRIORITY_KEYS[index]}=${value}`,
            ]
          : [],
      )
      .slice(0, 3);
  }
  const preview = inline(parts.join(" "));
  const tool = { id, name, preview };
  search.add(name);
  for (const value of values) {
    if (!value) continue;
    search.add(value);
    if (value === path) search.add(value.replaceAll("\\", "/"));
  }
  return { tool, searchText: [...search].join("\n") };
}
