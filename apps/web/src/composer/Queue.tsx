import {
  type ConversationViewPayload,
  INPUT_ENTRY_KIND,
  type InputMode,
  inboxStateOf,
  type ProjectId,
  type QueuedConversationInput,
  selectQueuedInputs,
} from "@eevee/protocol";
import { ArrowUp, Paperclip, Pencil, X } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { useQuery } from "../lib/use-query.ts";
import { Button, errorToast, IconButton } from "../ui/index.ts";
import { draftGroups } from "./back-layer-model.ts";
import { editReturned, type Returned } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { rememberSelection } from "./input-model.ts";
import { useLabels } from "./labels.ts";

type Row = QueuedConversationInput | Returned;
type Operation = "stop" | "edit" | "remove" | "now";

export function useQueue(
  projectId: ProjectId,
  active: boolean,
  store: DraftStore,
  view: ConversationViewPayload | undefined,
  connected: boolean,
  area: RefObject<HTMLTextAreaElement | null>,
) {
  const t = useLabels();
  const [busy, setBusy] = useState<Operation>();
  const running = useRef(false);
  const [restored, restore] = useState<Returned[]>([]);
  const { draft, outbox, sending, loading } = store.snapshot();
  const inbox = inboxStateOf(view);
  const queued = useMemo(
    () =>
      active
        ? selectQueuedInputs(inbox)
            .filter(
              (item) =>
                !item.entryKind ||
                item.entryKind === "pi.user" ||
                item.entryKind === INPUT_ENTRY_KIND,
            )
            .toSorted((a, b) => Number(a.mode === "followUp") - Number(b.mode === "followUp"))
        : [],
    [active, inbox],
  );
  const { data, error, refresh } = useQuery(
    `${projectId}:returns:${connected}`,
    active && !busy && !sending,
    (signal) => client.listRouterReturns(projectId, signal),
  );
  useEffect(() => {
    if (active) {
      window.addEventListener("focus", refresh);
      return () => window.removeEventListener("focus", refresh);
    }
  }, [active, refresh]);
  useEffect(() => {
    if (data) restore(data.restored);
  }, [data]);
  const groups = draftGroups(queued, restored, draft.returned?.id, outbox?.returned?.id);
  const disabled = !!busy || !!loading || sending || !active;
  const blocked =
    disabled ||
    !!draft.returned ||
    !!outbox ||
    draft.attachments.some((file) => file.status === "uploading");
  async function run(operation: Operation, row?: Row) {
    if (disabled || running.current || (blocked && (operation === "edit" || operation === "now")))
      return;
    running.current = true;
    setBusy(operation);
    try {
      if (operation === "stop") {
        const { restored } = await client.stopRouter(projectId);
        restore((items) => [
          ...items.filter((a) => !restored.some((b) => b.id === a.id)),
          ...restored,
        ]);
      } else if (row) {
        const pending = "mode" in row;
        if (!pending && operation === "remove") {
          await client.dismissRouterReturn(projectId, row.id);
          restore((items) => items.filter((item) => item.id !== row.id));
          return;
        }
        const item = pending
          ? (await client.withdrawRouterInput(projectId, row.id)).restored.find(
              (item) => item.id === row.id,
            )
          : row;
        if (!item) throw new Error(t.gone);
        restore((items) => [...items.filter((a) => a.id !== item.id), item]);
        const current = store.snapshot();
        if (
          operation === "remove" ||
          current.sending ||
          current.draft.returned ||
          current.outbox ||
          current.draft.attachments.some((a) => a.status === "uploading")
        )
          return;
        const mode: InputMode = pending && operation !== "now" ? row.mode : "steer";
        if (area.current) rememberSelection(current.draft, area.current);
        store.replace(editReturned(current.draft, item, mode));
        if (operation === "now")
          await store.send((input) => client.sendRouterMessage(projectId, input), mode);
        else store.focus(true);
      }
    } catch (reason) {
      errorToast(operation === "stop" ? t.stopFailed : t.queueFailed, reason);
    } finally {
      running.current = false;
      setBusy(undefined);
    }
  }
  const notice = !!error && (
    <div className="cmp-error" role="alert">
      <span>{errorDetail(error)}</span>
      <Button size="sm" onClick={refresh}>
        <span>{t.retry}</span>
      </Button>
    </div>
  );
  function rows(group: keyof typeof groups) {
    return groups[group].map((row) => (
      <QueueRow key={row.id} row={row} run={run} disabled={disabled} locked={blocked} />
    ));
  }
  return { ...groups, rows, notice, busy, stop: () => run("stop") };
}

export function rowText(row: Row, fallback: string) {
  return (
    row.text.trim() || row.annotations?.[0]?.excerpt || row.annotations?.[0]?.feedback || fallback
  );
}

function QueueRow({
  row,
  run,
  disabled,
  locked,
}: {
  row: Row;
  run: (op: Operation, row: Row) => void;
  disabled: boolean;
  locked: boolean;
}) {
  const t = useLabels();
  const [full, setFull] = useState(false);
  const mode = "mode" in row ? row.mode : undefined;
  const files = "mode" in row ? row.attachmentCount : row.attachments?.length;
  const text = rowText(row, t.file);
  return (
    <div className="cmp-queue-row">
      <button
        type="button"
        className="cmp-row-text"
        aria-expanded={full}
        title={text}
        onClick={() => setFull(!full)}
      >
        <span>{text}</span>
      </button>
      {!!files && (
        <span className="cmp-count">
          <Paperclip size={12} />
          {files}
        </span>
      )}
      {mode === "followUp" && (
        <IconButton size="sm" disabled={locked} aria-label={t.now} onClick={() => run("now", row)}>
          <ArrowUp size={14} />
        </IconButton>
      )}
      <IconButton
        size="sm"
        disabled={locked}
        aria-label={mode ? t.withdraw : t.edit}
        onClick={() => run("edit", row)}
      >
        <Pencil size={16} />
      </IconButton>
      <IconButton
        size="sm"
        disabled={disabled}
        aria-label={mode ? t.withdrawOnly : t.discard}
        onClick={() => run("remove", row)}
      >
        <X size={16} />
      </IconButton>
    </div>
  );
}
