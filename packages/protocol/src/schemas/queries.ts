import { bool, int, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { TASK_FILTER_MAX_CONTEXT_LINES } from "../tasks.ts";
import {
  ScanOrderSchema,
  TaskListStatusFilterSchema,
  TaskReadModeSchema,
  TicketIdSchema,
} from "./common.ts";
import { TodayDateSchema, TodayTodoStateSchema } from "./today.ts";

export const EntriesQuerySchema = obj({
  order: opt(ScanOrderSchema),
  limit: opt(int({ minimum: 1, maximum: 500 })),
  minEntryId: opt(int({ minimum: 1 })),
  maxEntryId: opt(int({ minimum: 1 })),
  cursor: opt(str()),
});

const listTasksQueryFields = {
  status: opt(TaskListStatusFilterSchema),
  limit: opt(int({ minimum: 1, maximum: 100 })),
};

export const ListTasksQuerySchema = obj(listTasksQueryFields);
export type ListTasksQuery = Static<typeof ListTasksQuerySchema>;

export const ListProjectTasksQuerySchema = obj({
  ...listTasksQueryFields,
  ticketId: opt(TicketIdSchema),
});
export type ListProjectTasksQuery = Static<typeof ListProjectTasksQuerySchema>;

const ticketPage = {
  before: opt(int({ minimum: 1 })),
  limit: opt(int({ minimum: 1, maximum: 100 })),
};
export const TicketEventsQuerySchema = obj(ticketPage);
export type TicketEventsQuery = Static<typeof TicketEventsQuerySchema>;
export const TicketAcceptancesQuerySchema = obj(ticketPage);
export type TicketAcceptancesQuery = Static<typeof TicketAcceptancesQuerySchema>;
export const TicketMentionsQuerySchema = obj(ticketPage);
export type TicketMentionsQuery = Static<typeof TicketMentionsQuerySchema>;

export const TICKET_RESULT_PAGE_SIZE = 20;
export const TicketResultsQuerySchema = obj({
  ...ticketPage,
  reportsOnly: opt(bool()),
});
export type TicketResultsQuery = Static<typeof TicketResultsQuerySchema>;

export const SearchTodayQuerySchema = obj({
  query: opt(str()),
  todo: opt(TodayTodoStateSchema),
});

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
  workspace: opt(int({ minimum: 0 })),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type ProjectFilesQuery = Static<typeof ProjectFilesQuerySchema>;

export const ResolveProjectFileQuerySchema = obj({
  path: str({ minLength: 1 }),
  workspace: opt(str({ minLength: 1 })),
  routerEntryId: opt(int({ minimum: 1 })),
});
export type ResolveProjectFileQuery = Static<typeof ResolveProjectFileQuerySchema>;

export const ProjectFileTreeQuerySchema = obj({
  workspace: opt(int({ minimum: 0 })),
  refresh: opt(bool()),
});
export type ProjectFileTreeQuery = Static<typeof ProjectFileTreeQuerySchema>;

export const ListDirectoriesQuerySchema = obj({
  path: opt(str()),
  q: opt(str()),
  limit: opt(int({ minimum: 1, maximum: 200 })),
});
export type ListDirectoriesQuery = Static<typeof ListDirectoriesQuerySchema>;

export const ProjectHistoryCursorsSchema = obj({
  tickets: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  questions: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  today: opt(TodayDateSchema),
});
export type ProjectHistoryCursors = Static<typeof ProjectHistoryCursorsSchema>;
