import type { ProjectId } from "../ids.ts";
import {
  type EditTodayRequest,
  ListTodayResponseSchema,
  SearchTodayResponseSchema,
  TodayPageResponseSchema,
  type TodayTodoState,
} from "../schemas/today.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

type SearchTodayOptions = {
  readonly query?: string;
  readonly todo?: TodayTodoState;
  readonly signal?: AbortSignal;
};

export function createTodayClient(transport: HttpTransport) {
  const base = (projectId: ProjectId) => `/projects/${encodeURIComponent(projectId)}/today`;
  return {
    listTodayPages: (projectId: ProjectId, signal?: AbortSignal) =>
      transport.get(base(projectId), ListTodayResponseSchema, signal),
    getTodayPage: (projectId: ProjectId, date: string, signal?: AbortSignal) =>
      transport.get(
        `${base(projectId)}/${encodeURIComponent(date)}`,
        TodayPageResponseSchema,
        signal,
      ),
    editTodayPage: (
      projectId: ProjectId,
      date: string,
      input: EditTodayRequest,
      signal?: AbortSignal,
    ) =>
      transport.patch(
        `${base(projectId)}/${encodeURIComponent(date)}`,
        TodayPageResponseSchema,
        input,
        signal,
      ),
    searchToday: (projectId: ProjectId, opts?: SearchTodayOptions) =>
      transport.get(
        `/projects/${encodeURIComponent(projectId)}/today-search${buildQuery({
          query: opts?.query,
          todo: opts?.todo,
        })}`,
        SearchTodayResponseSchema,
        opts?.signal,
      ),
  };
}
