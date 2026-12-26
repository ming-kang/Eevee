import {
  CATALOG,
  compile,
  controlValues,
  type Diagnostic,
  genuiMarkdown,
  isEmptyView,
  isOverBudget,
  losesContent,
  type Program,
  REPLACEMENTS,
  render,
  type ViewNode,
  viewMarkdown,
} from "@eevee/genui";
import { Quote, RotateCcw } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { copyText } from "../copy-text.ts";
import { parseEeveeRef } from "../eevee-links.ts";
import { useI18n } from "../i18n.tsx";
import type { Locale, LocaleKey } from "../i18n-core.ts";
import { openEeveeRef, type RichMarkdownEnv } from "../rich-markdown.tsx";
import type { SurfaceProps } from "./block.tsx";
import { type BlockState, createBlockState } from "./block-state.ts";
import { setBlockText } from "./block-text.ts";
import { visibleText } from "./fill-draft.ts";
import { Body } from "./layout.tsx";
import { blockId, savedStates } from "./saved-state.ts";
import {
  readsChanged,
  type TicketReads,
  type TicketSource,
  trackTickets,
  unresolvedTickets,
} from "./tickets.ts";
import { toReact } from "./to-react.tsx";
import { Working } from "./working.tsx";

type Action = "draft" | "open" | "copy";
type Problem = { readonly text: LocaleKey; readonly cause?: Diagnostic };
type Evaluation = {
  readonly program: Program;
  readonly tree: ViewNode;
  readonly diagnostics: readonly Diagnostic[];
  readonly reads: TicketReads;
};

const QUOTED_VALUES = 12;
const COPIED_CHARS = 24;
const SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const KEY_USERS = "input, [role=tab], .genui-plot";

function useBlockState(id: string, live: boolean): BlockState {
  const [store] = useState(() => createBlockState(savedStates.read(id)));
  useEffect(() => {
    if (!live) return;
    const save = () => savedStates.write(id, store.changes());
    if (store.touched().length) save();
    return store.subscribe(save);
  }, [id, live, store]);
  return store;
}

function useTicketSource(env: RichMarkdownEnv) {
  const { tickets, waitingTickets, isTicketGone } = env;
  const [fetched, refetched] = useReducer((count: number) => count + 1, 0);
  const source = useMemo<TicketSource>(() => {
    void fetched;
    return { tickets, waitingTickets, gone: isTicketGone };
  }, [tickets, waitingTickets, isTicketGone, fetched]);
  return { source, refetched };
}

function useEvaluation({
  program,
  store,
  env,
  locale,
  act,
  failed,
}: {
  program: Program;
  store: BlockState;
  env: RichMarkdownEnv;
  locale: Locale;
  act: (action: Action, text: string) => void;
  failed: (cause: Diagnostic) => void;
}): Evaluation | undefined {
  const version = useSyncExternalStore(store.subscribe, store.version);
  const { source: latest, refetched } = useTicketSource(env);
  const [source, setSource] = useState(latest);
  const last = useRef<TicketReads>(undefined);

  const evaluation = useMemo(() => {
    void version;
    if (!program.ok) return undefined;
    const { reads, useTicket } = trackTickets(source, last.current);
    const { tree, diagnostics } = render(program, {
      state: store,
      catalog: CATALOG,
      replacements: REPLACEMENTS,
      locale,
      host: {
        useTicket,
        draft: (text) => act("draft", text),
        open: (text) => act("open", text),
        copy: (text) => act("copy", text),
      },
      onDiagnostic: failed,
    });
    return { program, tree, diagnostics, reads };
  }, [program, version, source, store, locale, act, failed]);

  const reads = evaluation?.reads;
  if (reads && source !== latest && readsChanged(reads, latest)) setSource(latest);
  const { ensureTicket } = env;
  useEffect(() => {
    last.current = reads;
    for (const id of unresolvedTickets(reads?.keys() ?? [], latest))
      void ensureTicket(id).then(refetched);
  }, [reads, latest, ensureTicket, refetched]);
  return evaluation;
}

const causeText = ({ line, message }: Diagnostic) =>
  `GenUI: ${line === undefined ? "" : `line ${line}: `}${message}`;

function ticketCards(node: ViewNode): string[] {
  if (typeof node === "string") return [];
  const ref = node.tag === "Ticket" ? parseEeveeRef(String(node.props.href)) : undefined;
  return [...(ref?.kind === "ticket" ? [ref.ticketId] : []), ...node.children.flatMap(ticketCards)];
}

const isUsable = (evaluation: Evaluation | undefined): evaluation is Evaluation =>
  evaluation !== undefined && !isOverBudget(evaluation.diagnostics);

export function Surface({
  code,
  closed,
  index,
  streaming,
  access,
  env,
  message,
  routerEntryId,
  source,
}: SurfaceProps) {
  const { t, locale } = useI18n();
  const { projectId } = env;
  const live = access === "full" && message !== undefined;
  const id = blockId(projectId, message?.key ?? "", index);
  const store = useBlockState(id, live);
  const [problem, setProblem] = useState<Problem>();
  const [sourceShown, setSourceShown] = useState(false);
  const pressed = useRef("");
  const fills = useRef(new Map<string, string>());

  function act(action: Action, text: string) {
    if (!live) return setProblem({ text: "This block can’t control Eevee." });
    if (action === "draft") {
      const fill = env.fillDraft(text, fills.current.get(pressed.current));
      if ("refused" in fill) return setProblem({ text: fill.refused });
      fills.current.set(pressed.current, fill.text);
    } else if (action === "copy") {
      const copied = visibleText(text);
      const start = copied.slice(0, COPIED_CHARS).replace(/\s+/g, " ");
      void copyText(
        copied,
        "Copied “{message}”",
        copied.length > COPIED_CHARS ? `${start}…` : start,
      );
    } else {
      const ref = parseEeveeRef(text, routerEntryId);
      if (!ref) return setProblem({ text: "This link doesn’t lead anywhere." });
      openEeveeRef(env, ref);
    }
  }
  const latestAct = useRef(act);
  useLayoutEffect(() => {
    latestAct.current = act;
  });
  const runAction = useCallback(
    (action: Action, text: string) => latestAct.current(action, text),
    [],
  );
  const eventFailed = useCallback(
    (cause: Diagnostic) => setProblem({ text: "That didn’t work, so nothing changed.", cause }),
    [],
  );
  const [crashes, addCrash] = useReducer((count: number) => count + 1, 0);

  const program = useMemo(() => compile(code, { partial: !closed }), [code, closed]);
  const evaluation = useEvaluation({
    program,
    store,
    env,
    locale,
    act: runAction,
    failed: eventFailed,
  });
  const [good, setGood] = useState(evaluation);
  if (streaming && isUsable(evaluation) && good !== evaluation) setGood(evaluation);
  const shown = isUsable(evaluation) ? evaluation : streaming ? good : undefined;
  const tree = shown?.tree;
  const empty = !tree || isEmptyView(tree);

  const content = useMemo<ReactNode>(
    () =>
      tree &&
      toReact(tree, {
        streaming,
        crashed: addCrash,
        run(tag, key, handler) {
          setProblem(undefined);
          pressed.current = key;
          if (tag === "Input") store.typing(handler);
          else handler();
        },
      }),
    [tree, streaming, store],
  );
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (section.current && tree)
      setBlockText(section.current, {
        initial: () => genuiMarkdown(code, locale) ?? "",
        current: () => viewMarkdown(tree),
      });
  }, [code, locale, tree]);
  const changed = live && store.touched().length > 0;
  const reset = changed && (
    <button
      type="button"
      className="transcript-action"
      onClick={() => {
        setProblem(undefined);
        store.reset();
      }}
    >
      <RotateCcw /> {t("Reset")}
    </button>
  );

  if (!streaming && (!closed || empty)) {
    const reason = closed && (evaluation?.diagnostics ?? program.diagnostics)[0];
    return (
      <>
        {closed && (
          <p className="genui-failed" title={reason ? reason.message : undefined}>
            {t("This block can’t be shown, so here is its source.")}
            {reset}
          </p>
        )}
        {source}
      </>
    );
  }

  const gaps = streaming ? 0 : (shown?.diagnostics.filter(losesContent).length ?? 0) + crashes;
  const tickets = streaming || !tree ? [] : [...(shown?.reads.keys() ?? []), ...ticketCards(tree)];
  const updated = tickets.some(
    (ticket) =>
      (env.tickets.get(ticket)?.updatedAt ?? 0) > (message?.at ?? Number.POSITIVE_INFINITY),
  );
  const values = changed && message.quote && tree ? controlValues(tree) : [];
  const building = streaming && (empty || !closed);

  function onKeyDown(event: KeyboardEvent) {
    const { key, target } = event;
    if (SCROLL_KEYS.has(key) && target instanceof Element && target.closest(KEY_USERS))
      event.stopPropagation();
  }

  return (
    <section
      ref={section}
      className="genui"
      aria-label={t("Interactive block by the Router")}
      aria-busy={streaming || undefined}
      onKeyDown={onKeyDown}
    >
      {!empty && (
        <div className="genui-stack">
          <Body>{content}</Body>
        </div>
      )}
      {building && <Working />}
      {problem && (
        <p className="genui-problem" role="alert">
          {t(problem.text)}
          {problem.cause && message?.quote && (
            <button
              type="button"
              className="transcript-action"
              onClick={() => problem.cause && message.quote?.(causeText(problem.cause))}
            >
              <Quote /> {t("Tell the Router")}
            </button>
          )}
        </p>
      )}
      {(tickets.length > 0 || gaps > 0 || changed) && (
        <footer className="genui-host">
          {tickets.length > 0 && (
            <span>{t(updated ? "Live · changed since this reply" : "Live")}</span>
          )}
          {gaps > 0 && (
            <span>
              {t("{count} parts can’t be shown", { count: gaps })}
              <button
                type="button"
                className="transcript-action"
                aria-expanded={sourceShown}
                onClick={() => setSourceShown(!sourceShown)}
              >
                {t(sourceShown ? "Hide source" : "Show source")}
              </button>
            </span>
          )}
          {changed && (
            <span className="genui-host-actions">
              {reset}
              {values.length > 0 && (
                <button
                  type="button"
                  className="transcript-action"
                  onClick={() => message.quote?.(values.slice(0, QUOTED_VALUES).join("\n"))}
                >
                  <Quote /> {t("Quote current values")}
                </button>
              )}
            </span>
          )}
        </footer>
      )}
      {gaps > 0 && sourceShown && source}
    </section>
  );
}
