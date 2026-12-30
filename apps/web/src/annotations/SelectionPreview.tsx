import type { ProjectId } from "@eevee/protocol";
import { X } from "lucide-react";
import { type RefObject, useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { addAnnotation } from "../composer/draft-actions.ts";
import { draftStore } from "../composer/draft-store.ts";
import { useLocale } from "../i18n.ts";
import { sourceRoute } from "../lib/annotation-route.ts";
import { formatHash } from "../route.ts";
import { getRoute, subscribeRoute } from "../router-store.ts";
import { keyLabel } from "../shell-overlays/shortcuts.ts";
import { Button, IconButton } from "../ui/index.ts";
import { QuoteIcon } from "../ui/QuoteIcon.tsx";
import { available, historyAnnotation, mayFollowUp, type Preview } from "./selection.ts";
import { editable, rememberCopy, selection, useTextSelection } from "./use-selection.ts";
import "./selection.css";

type Props = {
  projectId: ProjectId;
  area: RefObject<HTMLTextAreaElement | null>;
  active: boolean;
};

function cancel(projectId: ProjectId) {
  selection.take(projectId)?.clear();
}

function confirm(projectId: ProjectId) {
  const pending = selection.take(projectId);
  if (!pending || getRoute().projectId !== projectId) return;
  const state = draftStore(projectId).snapshot();
  if (!available(state) || pending.draft !== state.draft) return;
  pending.clear();
  addAnnotation(projectId, pending.item);
}

function useFollowUp(projectId: ProjectId, area: Props["area"]) {
  useEffect(() => {
    const input = area.current;
    if (!input) return;
    const store = draftStore(projectId);
    const drop = () => selection.take(projectId);
    const unsubscribe = subscribeRoute(drop);
    let composing = false;
    let typing = false;
    const unwatch = store.subscribe(() => {
      const current = selection.snapshot();
      if (!current) return;
      const state = store.snapshot();
      if (!available(state) || (!typing && !composing && state.draft !== current.draft)) drop();
    });
    function intent(event: Event) {
      if (event.target === input) selection.enter();
      else if (!(event.target instanceof Element && event.target.closest(".an-preview"))) drop();
    }
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        !selection.snapshot() ||
        document.querySelector("dialog[open]")
      )
        return;
      const target = event.target instanceof Element && event.target;
      if (
        target &&
        (target.closest('[role="menu"],[role="dialog"]') ||
          (target !== input && target.closest(editable)))
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancel(projectId);
      } else if (
        target !== input &&
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "i"
      ) {
        event.preventDefault();
        confirm(projectId);
      }
    }
    function followUp(text: string) {
      const pending = drop();
      if (
        !pending ||
        !mayFollowUp(pending.draft) ||
        !text.trim() ||
        /^[/／]/.test(text) ||
        getRoute().projectId !== projectId
      )
        return;
      const state = store.snapshot();
      if (!available(state) || !state.draft.text || !mayFollowUp({ ...state.draft, text: "" }))
        return;
      store.change((draft) => ({ ...draft, annotations: [structuredClone(pending.item)] }));
    }
    function typed(event: Event) {
      if (event.target !== input) return;
      typing = false;
      if (!(event instanceof InputEvent) || event.isComposing || composing) return;
      if (event.inputType === "insertText") followUp(event.data ?? "");
      else drop();
    }
    function start() {
      composing = true;
    }
    function end(event: CompositionEvent) {
      composing = false;
      followUp(event.data);
    }
    const controller = new AbortController();
    const options = { signal: controller.signal };
    document.addEventListener("pointerdown", intent, { ...options, capture: true });
    document.addEventListener("focusin", intent, options);
    document.addEventListener("keydown", keydown, options);
    document.addEventListener("copy", rememberCopy, { ...options, capture: true });
    for (const event of ["copy", "cut", "paste", "drop"])
      document.addEventListener(event, drop, { ...options, capture: true });
    input.addEventListener(
      "input",
      () => {
        typing = true;
      },
      options,
    );
    document.addEventListener("input", typed, options);
    input.addEventListener("compositionstart", start, options);
    input.addEventListener("compositionend", end, options);
    window.addEventListener("pagehide", drop, options);
    return () => {
      controller.abort();
      unwatch();
      unsubscribe();
      drop();
    };
  }, [projectId, area]);
}

function origin({ item, projectId }: Preview) {
  const source = item.source;
  const route = sourceRoute(projectId, item);
  if (!route || !source) return;
  if (source.kind === "file") {
    const where = source.page ? ` · p.${source.page}` : route.line ? `:${route.line}` : "";
    const title = `${source.path}${where}${route.revision ? " · HEAD" : ""}`;
    return {
      route,
      label: `${source.path.split("/").at(-1)}${where}${route.revision ? " · HEAD" : ""}`,
      title: `${source.workspace} · ${title}`,
    };
  }
  const label =
    source.kind === "ticket"
      ? `${source.ticketId} · ${source.title}`
      : `${route.workerId ?? "Router"} · m-${route.entry}`;
  return { label, title: label, route };
}

export function SelectionPreview({ active, area, projectId }: Props) {
  const zh = useLocale() === "zh-CN";
  useFollowUp(projectId, area);
  useTextSelection(projectId, (element, excerpt) => {
    const root = element.closest<HTMLElement>(
      ".hs-context .hs-scroll [data-entry-id][data-conversation-id]",
    );
    if (root) return historyAnnotation(root.dataset, excerpt);
  });
  const pending = useSyncExternalStore(selection.subscribe, selection.snapshot);
  if (!pending || pending.projectId !== projectId) return null;
  const from = origin(pending);
  if (!from) return null;
  const auto = active && mayFollowUp(pending.draft);
  const action = zh ? "引用" : "Quote";
  const preview = (
    <div
      className="an-preview"
      data-floating={!active}
      onPointerDown={(event) => event.preventDefault()}
    >
      <QuoteIcon />
      <div className="an-text">
        <a href={formatHash(from.route)} title={from.title} onClick={() => cancel(projectId)}>
          {from.label}
        </a>
        <span title={pending.item.excerpt}>{pending.item.excerpt?.slice(0, 240)}</span>
      </div>
      <Button
        size="sm"
        variant="subtle"
        title={`${action} · ${keyLabel("Mod+I")}`}
        onClick={() => confirm(projectId)}
      >
        {auto ? (zh ? "引用或直接追问" : "Quote or start typing") : action}
      </Button>
      <IconButton
        size="sm"
        title={zh ? "取消引用 · Esc" : "Dismiss quote · Esc"}
        onClick={() => cancel(projectId)}
      >
        <X size={14} />
      </IconButton>
    </div>
  );
  return active ? preview : createPortal(preview, document.body);
}
