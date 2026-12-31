import { bool, int, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { TicketId } from "../ids.ts";
import { TASK_FILTER_MAX_CONTEXT_LINES } from "../tasks.ts";
import {
  ScanOrderSchema,
  TaskListStatusFilterSchema,
  TaskReadModeSchema,
  WorkspaceKeySchema,
} from "./common.ts";

export const EntriesQuerySchema = obj({
  order: opt(ScanOrderSchema),
  limit: opt(int({ minimum: 1, maximum: 500 })),
  minEntryId: opt(int({ minimum: 1 })),
  maxEntryId: opt(int({ minimum: 1 })),
  cursor: opt(str()),
});
export type EntriesQuery = Static<typeof EntriesQuerySchema>;

export const ListTasksQuerySchema = obj({
  status: opt(TaskListStatusFilterSchema),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type ListTasksQuery = Static<typeof ListTasksQuerySchema>;

const ticketPage = {
  before: opt(int({ minimum: 1 })),
  limit: opt(int({ minimum: 1, maximum: 100 })),
};
export const TicketMentionsQuerySchema = obj(ticketPage);
export type TicketMentionsQuery = Static<typeof TicketMentionsQuerySchema>;

export const TICKET_SEARCH_LIMIT = 50;
export const SearchTicketsQuerySchema = obj({
  q: str({ pattern: "\\S" }),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type SearchTicketsQuery = Static<typeof SearchTicketsQuerySchema>;

const TASK_STREAM_QUERY_PROPERTIES = {
  mode: opt(TaskReadModeSchema),
  bytes: opt(int({ minimum: 1 })),
  sinceBytes: opt(int({ minimum: 0 })),
} as const;

export const StreamTaskQuerySchema = obj(TASK_STREAM_QUERY_PROPERTIES);
export type StreamTaskQuery = Static<typeof StreamTaskQuerySchema>;

export const ReadTaskQuerySchema = obj({
  ...TASK_STREAM_QUERY_PROPERTIES,
  endByte: opt(int({ minimum: 0 })),
  filter: opt(str({ minLength: 1 })),
  contextLines: opt(int({ minimum: 0, maximum: TASK_FILTER_MAX_CONTEXT_LINES })),
});

export const ModelsQuerySchema = obj({
  provider: opt(str({ minLength: 1 })),
  available: opt(bool()),
});

export const WindowQuerySchema = obj({
  from: opt(int({ minimum: 1 })),
  min: opt(int({ minimum: 1 })),
  max: opt(int({ minimum: 1 })),
});

export const ProjectFilesQuerySchema = obj({
  q: opt(str()),
  workspace: opt(WorkspaceKeySchema),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type ProjectFilesQuery = Static<typeof ProjectFilesQuerySchema>;

const sourceNumber = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const LinkOriginSchema = union([
  obj({ entryId: sourceNumber }),
  obj({ conversationId: sourceNumber, taskId: sourceNumber, attempt: sourceNumber }),
  obj({ ticketId: TicketId.schema, revision: sourceNumber }),
]);
export type LinkOrigin = Static<typeof LinkOriginSchema>;

export const ResolveProjectFileQuerySchema = obj({
  path: str(),
  workspace: opt(WorkspaceKeySchema),
  origin: opt(LinkOriginSchema),
  diff: opt(bool()),
});
export type ResolveProjectFileQuery = Static<typeof ResolveProjectFileQuerySchema>;

export const ProjectFileTreeQuerySchema = obj({
  workspace: opt(WorkspaceKeySchema),
  refresh: opt(bool()),
});
export type ProjectFileTreeQuery = Static<typeof ProjectFileTreeQuerySchema>;

export const ProjectDirectoryQuerySchema = obj({
  workspace: WorkspaceKeySchema,
  binding: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  path: str({ minLength: 1, maxLength: 4096 }),
  cursor: opt(str({ minLength: 1, maxLength: 128 })),
});
export type ProjectDirectoryQuery = Static<typeof ProjectDirectoryQuerySchema>;

export const ListDirectoriesQuerySchema = obj({
  mode: opt(oneOf(["files", "directories"])),
  offset: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  sort: opt(oneOf(["name", "size", "modifiedAt"])),
  order: opt(oneOf(["asc", "desc"])),
  inspect: opt(bool()),
  path: opt(str()),
  q: opt(str()),
  limit: opt(int({ minimum: 1, maximum: 200 })),
});
export type ListDirectoriesQuery = Static<typeof ListDirectoriesQuerySchema>;

export const ProjectHistoryCursorSchema = obj({
  tickets: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
});
export type ProjectHistoryCursor = Static<typeof ProjectHistoryCursorSchema>;
