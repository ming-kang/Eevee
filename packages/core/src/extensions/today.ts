import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  NodeId,
  SearchTodayResponseSchema,
  TodayPageResponseSchema,
  validateWithSchema,
} from "@eevee/protocol";
import {
  editToday,
  formatTodayOutline,
  markRouterTodayRead,
  readTodayPage,
  searchToday,
} from "../today-ops.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const date = opt(
  str({
    description: "read, add, edit, or remove: YYYY-MM-DD (default: today). search spans all days.",
  }),
);
const nodeId = {
  ...NodeId.schema,
  description: "read (optional subtree), edit, or remove: node ID from read/search, e.g. n-1.",
};
const depth = opt(
  int({ minimum: 0, description: "read: maximum depth below the root or nodeId." }),
);
const query = opt(str({ description: "search: text to find." }));
const expectedRevision = opt(
  int({ minimum: 0, description: "add, edit, or remove: optional page revision guard from read." }),
);
const text = str({
  description:
    'add: one line or indented outline (prefix "- [ ] " for to-dos). edit: replacement text for one node.',
});
const patch = {
  todo: opt(
    StringEnum(["todo", "done", "none"] as const, {
      description: "search: filter by todo or done. add or edit: set todo state (none clears it).",
    }),
  ),
  parentId: opt(
    str({
      pattern: `^(?:${NodeId.source}|root)$`,
      description: 'add or edit: parent node ID, or "root" for the top level.',
    }),
  ),
  after: opt(
    str({
      pattern: `^(?:${NodeId.source}|first)$`,
      description:
        'add or edit: sibling node ID to place after, or "first" for the initial position.',
    }),
  ),
};

function position(value: string | undefined): NodeId | null | undefined {
  if (value === undefined) return;
  return value === "root" || value === "first" ? null : NodeId.parse(value);
}
const recursive = opt(
  bool({ description: "remove: delete child nodes too (default lifts children up)." }),
);
const inputSchema = union([
  obj({ action: lit("read"), date, nodeId: opt(nodeId), depth }),
  obj({ action: lit("search"), query, todo: patch.todo }),
  obj({ action: lit("add"), date, expectedRevision, text, ...patch }),
  obj({ action: lit("edit"), date, expectedRevision, nodeId, text: opt(text), ...patch }),
  obj({ action: lit("remove"), date, expectedRevision, nodeId, recursive }),
]);
const past = { add: "Added", edit: "Updated", remove: "Removed" };

export const todayTool = withToolPromptMeta(
  defineTool({
    name: "today",
    description:
      "Read, search, or update Today, the daily outline shared with the user. Change Today only when requested; a note is context, not permission to start work. Mention a Ticket with @t-1 to link it without starting work.",
    parameters: obj({
      action: StringEnum(["read", "search", "add", "edit", "remove"] as const, {
        description: "read a day or subtree, search all days, add lines, edit, or remove one node.",
      }),
      date,
      nodeId: opt(nodeId),
      depth,
      query,
      expectedRevision,
      text: opt(text),
      ...patch,
      recursive,
    }),
    structuredOutputSchema: union([TodayPageResponseSchema, SearchTodayResponseSchema]),
    execute: async (args, api, context) => {
      const parsed = validateWithSchema(inputSchema, args);
      if (!parsed.ok)
        return toolErrorResult(
          "Use only fields for the selected action. Add requires text without nodeId; edit and remove require nodeId.",
        );
      const input = parsed.value;
      try {
        if (input.action === "read") {
          const page = await readTodayPage(api, input.date, context);
          const outline = formatTodayOutline(page, { nodeId: input.nodeId, depth: input.depth });
          await markRouterTodayRead(api, page, context);
          return toolResult(
            `Today ${page.date} (revision ${page.revision}):\n${outline || "(empty)"}`,
            { page },
          );
        }
        if (input.action === "search") {
          if (input.todo === "none")
            return toolErrorResult("todo can be 'todo' or 'done' when searching.");
          const matches = await searchToday(api, { query: input.query, todo: input.todo }, context);
          const rows = matches.map(({ date, node }) => {
            const mark = node.todo === undefined ? "" : node.todo === "done" ? "[x] " : "[ ] ";
            return `- ${date} ${mark}${singleLine(node.text)} {${node.id}}`;
          });
          return toolResult(rows.join("\n") || "No matching notes.", { matches });
        }
        const { action, date, expectedRevision } = input;
        if (
          input.action === "edit" &&
          [input.text, input.todo, input.parentId, input.after].every(
            (value) => value === undefined,
          )
        )
          return toolErrorResult("Edit requires a change to text, todo, parentId or after.");
        const { page, nodeIds } = await editToday(
          api,
          date,
          {
            expectedRevision,
            nodeId: input.action === "add" ? undefined : input.nodeId,
            ...(input.action === "remove"
              ? { remove: true, recursive: input.recursive }
              : {
                  text: input.text,
                  parentId: position(input.parentId),
                  after: position(input.after),
                  todo: input.todo === "none" ? null : input.todo,
                }),
          },
          context,
          "router",
        );
        await markRouterTodayRead(api, page, context);
        return toolResult(
          `${past[action]} ${nodeIds.join(", ")} on ${page.date} (revision ${page.revision}).`,
          { page },
        );
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  }),
  { promptSnippet: "Read, search, or edit Today on request" },
);
