import { errorDetail } from "./errors.ts";

export const LIST_TOAST_KEY = "projects:list-error";
export const STREAM_TOAST_KEY = "projects:stream-error";
export const UNREADABLE_TOAST_KEY = "projects:unreadable";

export type NoticeIncident = { present: boolean; persistent: boolean; dismissed: boolean };
export const initialNoticeIncident: NoticeIncident = {
  present: false,
  persistent: false,
  dismissed: false,
};

export function syncNoticeIncident(
  state: NoticeIncident,
  present: boolean,
  graceElapsed = false,
): NoticeIncident {
  if (!present) return initialNoticeIncident;
  if (!state.present) return { present: true, persistent: graceElapsed, dismissed: false };
  if (graceElapsed && !state.persistent) return { ...state, persistent: true };
  return state;
}

export function dismissNoticeIncident(state: NoticeIncident): NoticeIncident {
  return state.dismissed ? state : { ...state, dismissed: true };
}

const genericStreamDetail =
  /^(?:closed|stream disconnected|cannot reach the eevee engine|networkerror.*|failed to fetch|load failed)$/i;

function streamNoticeDetail(streamError: unknown, impact: string) {
  const raw = errorDetail(streamError).trim();
  if (!raw || genericStreamDetail.test(raw)) return impact;
  return `${impact}\n${raw}`;
}

export function projectSyncNotices(input: {
  listError: unknown;
  streamError: unknown;
  streamPersistent: boolean;
  inlineListError: boolean;
  t: { loadFailed: string; streamError: string; streamImpact: string };
}) {
  const list =
    input.listError !== undefined && !input.inlineListError
      ? { title: input.t.loadFailed, detail: errorDetail(input.listError) }
      : null;
  const stream =
    input.streamError !== undefined && input.streamPersistent
      ? {
          title: input.t.streamError,
          detail: streamNoticeDetail(input.streamError, input.t.streamImpact),
        }
      : null;
  return { list, stream };
}
