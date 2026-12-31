import { Check, PencilLine, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { Button, IconButton } from "../../ui/index.ts";

export type Feedback = {
  text: string;
  edit?: () => void;
  undo?: () => Promise<void>;
  failed?: boolean;
};

export function MarkFeedback({ notice, close }: { notice: Feedback; close: () => void }) {
  const locale = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let remaining = 10000,
      start = Date.now(),
      timer: number | undefined;
    function pause() {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
      remaining -= Date.now() - start;
    }
    function resume() {
      if (timer !== undefined || el?.matches(":hover,:focus-within")) return;
      start = Date.now();
      timer = window.setTimeout(close, Math.max(remaining, 500));
    }
    el.addEventListener("mouseenter", pause);
    el.addEventListener("mouseleave", resume);
    el.addEventListener("focusin", pause);
    el.addEventListener("focusout", resume);
    resume();
    return () => {
      pause();
      el.removeEventListener("mouseenter", pause);
      el.removeEventListener("mouseleave", resume);
      el.removeEventListener("focusin", pause);
      el.removeEventListener("focusout", resume);
    };
  }, [close]);
  return (
    <div ref={ref} className="hs-mark-feedback" role="status" data-failed={notice.failed}>
      {!notice.failed && <Check size={15} />}
      <span>{notice.text}</span>
      {notice.edit && (
        <Button size="sm" onClick={notice.edit}>
          <PencilLine size={14} />
          {pickLabel(locale, "写笔记", "Add note")}
        </Button>
      )}
      {notice.undo && (
        <Button size="sm" onClick={() => void notice.undo?.()}>
          {pickLabel(locale, "撤销", "Undo")}
        </Button>
      )}
      <IconButton size="sm" title={pickLabel(locale, "关闭", "Dismiss")} onClick={close}>
        <X size={14} />
      </IconButton>
    </div>
  );
}
