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

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function inline(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= PREVIEW_CHARS
    ? single
    : `${single.slice(0, boundary(single, PREVIEW_CHARS - 1))}…`;
}

export function summarizeToolCalls(
  calls: readonly { id: string; name: string; arguments: JsonObject }[],
): { tools: TreeToolSummary[]; searchText: string } {
  const tools: TreeToolSummary[] = [];
  const search = new Set<string>();
  for (const { id, name, arguments: args } of calls) {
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
    tools.push({ id, name, preview });
    search.add(name);
    for (const value of values) {
      if (!value) continue;
      const clipped = value.slice(0, 8192);
      search.add(clipped);
      search.add(clipped.replaceAll("\\", "/"));
    }
  }
  return { tools, searchText: [...search].join("\n") };
}
