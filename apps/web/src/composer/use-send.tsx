import type { LiveState, ProjectId } from "@eevee/protocol";
import { X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { useQuery } from "../lib/use-query.ts";
import { navigate } from "../router-store.ts";
import { Button, Dialog, errorToast, IconButton, pushToast } from "../ui/index.ts";
import { compactRequest } from "./completion-model.ts";
import { canSend, emptyDraft, hasContent } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { stoppable } from "./input-model.ts";
import { useLabels } from "./labels.ts";
import type { useQueue } from "./Queue.tsx";

export function useSend(
  projectId: ProjectId,
  active: boolean,
  store: DraftStore,
  queue: ReturnType<typeof useQueue>,
  live: LiveState | undefined,
) {
  const t = useLabels();
  const [confirm, setConfirm] = useState(false);
  const [cooldown, setCooldown] = useState(false);
  const { draft, sending, outbox, error, loading, unsaved, compact: attempt } = store.snapshot();
  const compacting = !!attempt && attempt.error === undefined;
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const readiness = useQuery(`${projectId}:ready`, active, (signal) => client.ready(signal));
  const issue = readiness.data?.issues.find(
    (i) => i.area === "router_model" || (i.area === "auth" && i.role === "router"),
  );
  useEffect(() => {
    if (!active) return;
    const reload = readiness.refresh;
    window.addEventListener("eevee:settings-changed", reload);
    if (issue) window.addEventListener("focus", reload);
    return () => {
      window.removeEventListener("eevee:settings-changed", reload);
      window.removeEventListener("focus", reload);
    };
  }, [active, issue, readiness.refresh]);
  const compact = compactRequest(draft.text);
  const compactBlocked =
    !!compact &&
    !!(
      draft.pastes.length ||
      draft.attachments.length ||
      draft.annotations.length ||
      draft.returned
    );
  const busy = sending || !!queue.busy;
  const locked = !active || loading || busy;
  const running = live?.run !== undefined;
  const stop = stoppable(live) && !hasContent(draft);
  const mode = draft.submission?.mode ?? draft.returned?.mode ?? (running ? "steer" : "followUp");
  const blocked =
    locked ||
    !!issue ||
    !!outbox ||
    !canSend(draft) ||
    compactBlocked ||
    (!!compact && (!!live?.compactions?.length || !!attempt));
  const buttonLabel = stop
    ? t.stop
    : compact
      ? t.compact
      : running
        ? mode === "steer"
          ? t.steer
          : t.followUp
        : t.send;
  async function compactNow(text: string, retry = false) {
    const request = compactRequest(text);
    if (!request || compacting || locked || live?.compactions?.length) return;
    store.setCompact({ text });
    if (!retry) store.replace(emptyDraft());
    store.focus(true);
    try {
      const result = await client.compactRouter(projectId, request);
      if (!result.compacted && result.reason === "failed")
        throw new Error(result.detail || t.compactFailed);
      store.setCompact();
      pushToast({
        title: result.compacted
          ? t.compactDone
          : result.reason === "stopped"
            ? t.stopped
            : t.tooShort,
      });
    } catch (reason) {
      store.setCompact({ text, error: errorDetail(reason) || t.compactFailed });
      errorToast(t.compactFailed, reason);
    }
  }
  function submit(action: "send" | "followUp" | "retry" = "send") {
    if (locked || issue || store.snapshot().draft !== draft) return;
    const retry = action === "retry" && !!outbox;
    if (!retry && blocked) return;
    if (!retry && compact) {
      void compactNow(draft.text);
      return;
    }
    setCooldown(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCooldown(false), 450);
    void store
      .send(
        (input) => client.sendRouterMessage(projectId, input),
        action === "followUp" ? "followUp" : mode,
        retry,
      )
      .catch((reason) => errorToast(t.sendFailed, reason));
    store.focus(true);
  }
  const stopNow = useEffectEvent(queue.stop);
  const allowStop = active && !busy && stoppable(live);
  useEffect(() => {
    if (!allowStop) return;
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        (event.target instanceof Element &&
          !event.target.closest(".cmp-root") &&
          event.target.closest('input,textarea,select,[contenteditable="true"]')) ||
        document.querySelector("dialog[open]")
      )
        return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === "Backspace") {
        event.preventDefault();
        void stopNow();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [allowStop]);
  const leave =
    draft.returned && !busy && !draft.attachments.some((file) => file.status === "uploading")
      ? () => {
          if (store.snapshot().draft === draft && draft.returned) {
            store.replace(draft.returned.previous);
            store.focus(true);
          }
        }
      : undefined;
  const failed = !!error || (!sending && !!(outbox || draft.submission));
  const notices = (
    <>
      {unsaved && (
        <div className="cmp-error" role="alert">
          <span>{t.unsaved}</span>
        </div>
      )}
      {issue && (
        <div className="cmp-error" role="status">
          <span>{errorDetail(issue)}</span>
          <Button size="sm" onClick={readiness.refresh}>
            <span>{t.retry}</span>
          </Button>
          <Button
            size="sm"
            onClick={() =>
              navigate({
                projectId,
                view: "settings",
                section: issue.area === "router_model" ? "models" : "providers",
                q: issue.area === "auth" ? issue.provider : undefined,
              })
            }
          >
            <span>{t.settings}</span>
          </Button>
        </div>
      )}
      {compactBlocked && (
        <div className="cmp-error" role="status">
          <span>{t.compactBlocked}</span>
        </div>
      )}
      {compacting && (
        <div className="cmp-info" role="status">
          <span>{t.compactPending}</span>
        </div>
      )}
      {attempt?.error && (
        <div className="cmp-error" role="alert">
          <span title={attempt.text}>
            {t.compactFailed} · {attempt.error} · {attempt.text.slice(0, 64)}
          </span>
          <Button
            size="sm"
            disabled={!!locked || !!issue || !!live?.compactions?.length}
            onClick={() => void compactNow(attempt.text, true)}
          >
            <span>{t.retry}</span>
          </Button>
          <IconButton aria-label={t.close} size="sm" onClick={() => store.setCompact()}>
            <X size={14} />
          </IconButton>
        </div>
      )}
      {failed && (
        <div className="cmp-error" role="alert">
          <span>
            {error ? `${t.sendFailed} · ${error}` : t.interruptedSend}
            {outbox &&
              ` · ${(outbox.text || outbox.pastes[0]?.name || outbox.attachments[0]?.name || t.annotation).slice(0, 64)}`}
          </span>
          <Button size="sm" disabled={!!locked || !!issue} onClick={() => submit("retry")}>
            <span>{t.retry}</span>
          </Button>
          {outbox && (
            <IconButton size="sm" aria-label={t.discard} onClick={() => setConfirm(true)}>
              <X size={14} />
            </IconButton>
          )}
        </div>
      )}
      {draft.returned && (
        <div className="cmp-info">
          <span>{t.editing}</span>
          <Button size="sm" disabled={!leave} onClick={leave}>
            <span>{t.leave}</span>
          </Button>
        </div>
      )}
      {running && hasContent(draft) && !draft.submission && !draft.returned && !compact && (
        <div className="cmp-later">
          <Button
            size="sm"
            disabled={!!blocked}
            title={`${t.followUp} · Ctrl+Shift+Enter`}
            onClick={() => submit("followUp")}
          >
            <span>{t.followUp}</span>
          </Button>
        </div>
      )}
      <Dialog
        open={confirm}
        title={t.confirmDiscard}
        width="sm"
        onClose={() => setConfirm(false)}
        footer={
          <Button
            onClick={() => {
              store.discardUnconfirmed();
              setConfirm(false);
            }}
          >
            <span>{t.discard}</span>
          </Button>
        }
      >
        {t.discardHelp}
      </Dialog>
    </>
  );
  return {
    leave,
    submit,
    notices,
    running,
    stop,
    buttonLabel,
    disabled: stop ? !!locked || cooldown : !!blocked,
    busy: sending || queue.busy === "stop",
  };
}
