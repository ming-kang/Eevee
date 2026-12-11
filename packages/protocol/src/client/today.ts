import {
  type ConvertTodayNodeRequest,
  ConvertTodayNodeResponseSchema,
  type EditTodayRequest,
  ListTodayResponseSchema,
  SearchTodayResponseSchema,
  TodayPageResponseSchema,
  type TodayTodoState,
} from "../schemas/today.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type SearchTodayOptions = {
  readonly query?: string;
  readonly todo?: TodayTodoState;
  readonly signal?: AbortSignal;
};

export function createTodayClient(transport: HttpTransport) {
  const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/today`;
  return {
    listTodayPages: (projectId: string, signal?: AbortSignal) =>
      transport.get(base(projectId), ListTodayResponseSchema, signal),
    getTodayPage: (projectId: string, date: string, signal?: AbortSignal) =>
      transport.get(
        `${base(projectId)}/${encodeURIComponent(date)}`,
        TodayPageResponseSchema,
        signal,
      ),
    editTodayPage: (
      projectId: string,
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
    convertTodayNode: (
      projectId: string,
      date: string,
      input: ConvertTodayNodeRequest,
      signal?: AbortSignal,
    ) =>
      transport.post(
        `${base(projectId)}/${encodeURIComponent(date)}/convert`,
        ConvertTodayNodeResponseSchema,
        input,
        signal,
      ),
    searchToday: (projectId: string, opts?: SearchTodayOptions) =>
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

export type TodayClient = ReturnType<typeof createTodayClient>;
