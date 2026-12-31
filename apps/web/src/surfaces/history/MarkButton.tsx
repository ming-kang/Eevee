import type { HistoryMark, ProjectId } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { Bookmark, PencilLine } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useVisible } from "../../render/use-visible.ts";
import { IconButton } from "../../ui/index.ts";
import { MarkedText } from "./Content.tsx";
import { markPreview } from "./history.ts";
import { MarkLinks } from "./MarkLinks.tsx";
import { placeAt, useMarkPanel, useUndo } from "./MarkPanel.tsx";
import { loadMarks, writeMark } from "./mark-data.ts";
import { knownMarks, personalMark, watchMessage } from "./marks.ts";
import "./mark.css";

type Props = { projectId: ProjectId; entryId: number; marks?: HistoryMark[] };
function useMarks({ projectId, entryId, marks }: Props) {
  const subscribe = useCallback(
    (listener: () => void) => (marks ? () => {} : watchMessage(projectId, entryId, listener)),
    [projectId, entryId, marks],
  );
  return useSyncExternalStore(subscribe, () => marks ?? knownMarks(projectId, entryId));
}

export function MarkButton(props: Props) {
  return props.marks ? <MarkControl {...props} /> : <ChatMark {...props} />;
}
function ChatMark(props: Props) {
  const { ref, visible } = useVisible<HTMLButtonElement>({ once: true });
  const { projectId, entryId } = props;
  useEffect(() => {
    if (visible) void loadMarks(projectId, entryId).catch(() => undefined);
  }, [visible, projectId, entryId]);
  return <MarkControl {...props} buttonRef={ref} />;
}
function MarkControl(props: Props & { buttonRef?: React.RefObject<HTMLButtonElement | null> }) {
  const { projectId, entryId } = props;
  const { begin, notify } = useMarkPanel();
  const undo = useUndo(projectId);
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const marks = useMarks(props);
  const mine = marks && personalMark(marks);
  async function activate(button: HTMLButtonElement) {
    if (pending.current) return;
    const place = placeAt(entryId, button);
    pending.current = true;
    try {
      if (!mine) setBusy(true);
      const previous = marks ?? (await loadMarks(projectId, entryId));
      if (!previous) {
        notify({ text: pickLabel(locale, "找不到这条消息", "Message unavailable"), failed: true });
        return;
      }
      const existing = personalMark(previous);
      if (existing) {
        begin(place, existing);
        return;
      }
      const result = await writeMark(projectId, entryId, null, { text: "", references: [] });
      if (!result) return;
      const saved = personalMark(result);
      if (saved)
        notify({
          text: pickLabel(locale, "已标记", "Marked"),
          edit: () => begin(place, saved),
          undo: undo(place, saved, null),
        });
    } catch (error) {
      const latest = knownMarks(projectId, entryId);
      const personal = latest && personalMark(latest);
      if (isApiError(error, "revision_conflict") && personal) begin(place, personal);
      else
        notify({
          text: pickLabel(locale, "未能标记，请重试", "Could not mark. Try again."),
          failed: true,
        });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <IconButton
      ref={props.buttonRef}
      className="hs-mark"
      size="sm"
      data-mark-id={entryId}
      aria-pressed={!!mine}
      aria-busy={busy}
      aria-label={
        mine
          ? pickLabel(locale, "编辑我的标记", "Edit my mark")
          : pickLabel(locale, "标记消息", "Mark message")
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => void activate(event.currentTarget)}
    >
      <Bookmark size={15} fill={mine ? "currentColor" : "none"} />
    </IconButton>
  );
}

export function MarkNotes(props: Props & { terms?: readonly string[]; preview?: boolean }) {
  const { projectId, entryId, terms = [] } = props;
  const { editing, begin, follow } = useMarkPanel();
  const locale = useLocale();
  const marks = useMarks(props);
  if (!marks?.length || (!props.marks && editing?.place.entryId !== entryId)) return null;
  return (
    <>
      {marks.map((mark) => {
        const mine = mark.author === "user";
        if (mine && ((!mark.text && !mark.references.length) || editing?.place.entryId === entryId))
          return null;
        const label = mine
          ? pickLabel(locale, "我的笔记", "My note")
          : pickLabel(locale, "Router 笔记", "Router note");
        const text = props.preview ? markPreview(mark.text, terms) : mark.text;
        const content = (
          <MarkedText text={text || pickLabel(locale, "已标记", "Marked")} terms={terms} />
        );
        return (
          <div className="hs-mark-note" data-author={mark.author} key={mark.author}>
            <div className="hs-note-text">
              <small>{label}</small>
              {mine ? (
                <button
                  type="button"
                  title={pickLabel(locale, "编辑我的标记", "Edit my mark")}
                  onClick={(event) =>
                    begin(placeAt(entryId, event.currentTarget), {
                      text: mark.text,
                      references: mark.references,
                    })
                  }
                >
                  <span>{content}</span>
                  <PencilLine size={13} />
                </button>
              ) : (
                <span>{content}</span>
              )}
            </div>
            <MarkLinks projectId={projectId} ids={mark.references} onFollow={follow} />
          </div>
        );
      })}
    </>
  );
}
