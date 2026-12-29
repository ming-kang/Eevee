import {
  CATALOG,
  check,
  controlValues,
  createCompiler,
  type Diagnostic,
  genuiMarkdown,
  interactionMessage,
  isBlank,
  isKept,
  losesContent,
  type Program,
  REPLACEMENTS,
  type Refusal,
  type Rendered,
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
import { BlockImages } from "./image.tsx";
import { Body } from "./layout.tsx";
import { blockId, savedStates } from "./saved-state.ts";
import {
  liveTickets,
  readsChanged,
  type TicketReads,
  type TicketSource,
  trackTickets,
  unresolvedTickets,
} from "./tickets.ts";
import { toReact } from "./to-react.tsx";
import { Working } from "./working.tsx";

type Action = "draft" | "open" | "copy";
type Problem = {
  readonly text: LocaleKey;
  readonly cause?: Diagnostic;
  /** Says what a block can't do, not that something is wrong. */
  readonly quiet?: boolean;
  /** Gone once the reply is no longer being written. */
  readonly passing?: boolean;
};
type Evaluation = Rendered & { readonly reads: TicketReads };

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
  accepts,
  refused,
  failed,
}: {
  program: Program;
  store: BlockState;
  env: RichMarkdownEnv;
  locale: Locale;
  act: (action: Action, text: string) => void;
  accepts: () => boolean;
  refused: (by: Refusal) => void;
  failed: (cause: Diagnostic) => void;
}): Evaluation {
  const version = useSyncExternalStore(store.subscribe, store.version);
  const { source: latest, refetched } = useTicketSource(env);
  const [source, setSource] = useState(latest);
  const last = useRef<TicketReads>(undefined);

  const evaluation = useMemo(() => {
    void version;
    const { reads, useTicket } = trackTickets(source, last.current);
    const rendered = render(program, {
      state: store,
      catalog: CATALOG,
      replacements: REPLACEMENTS,
      locale,
      host: {
        useTicket,
        draft: (text) => act("draft", text),
        open: (text) => act("open", text),
        copy: (text) => act("copy", text),
        accepts,
      },
      onRefused: refused,
      onDiagnostic: failed,
    });
    return { ...rendered, reads };
  }, [program, version, source, store, locale, act, accepts, refused, failed]);

  const { reads } = evaluation;
  if (source !== latest && readsChanged(reads, latest)) setSource(latest);
  const { watchTicket } = env;
  useEffect(() => {
    last.current = reads;
    const watches = unresolvedTickets(reads.keys(), latest).map((id) => watchTicket(id, refetched));
    return () => {
      for (const end of watches) end();
    };
  }, [reads, latest, watchTicket, refetched]);
  return evaluation;
}

function ticketCards(node: ViewNode, projectId: string): string[] {
  if (typeof node === "string") return [];
  const ref = node.tag === "Ticket" ? parseEeveeRef(String(node.props.href)) : undefined;
  const own = ref?.kind === "ticket" && (!ref.projectId || ref.projectId === projectId);
  return [
    ...(own ? [ref.ticketId] : []),
    ...node.children.flatMap((child) => ticketCards(child, projectId)),
  ];
}

function ErrorDetails({
  cause,
  code,
  where,
  quote,
}: {
  cause: Diagnostic;
  code?: string;
  where: string;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { message, offset, phase } = cause;
  const explanation = useMemo(() => {
    if (!expanded || !code || offset === undefined) return message;
    const { interaction } = check(code, {
      catalog: CATALOG,
      replacements: REPLACEMENTS,
      tryInteraction: true,
    });
    return interaction ? interactionMessage(interaction, { message, offset, phase }) : message;
  }, [expanded, code, offset, phase, message]);
  return (
    <details
      className="genui-diagnostic"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        {t("Error details")} · {where}
      </summary>
      <div>
        <span dir="auto">{explanation}</span>
        {quote && (
          <button
            type="button"
            className="transcript-action"
            onClick={() => quote(`${where}\n${explanation}`)}
          >
            <Quote /> {t("Quote error")}
          </button>
        )}
      </div>
    </details>
  );
}

export function Surface({
  code,
  closed,
  index,
  streaming,
  access,
  env,
  message,
  routerSource,
  source,
}: SurfaceProps) {
  const { t, locale } = useI18n();
  const { projectId } = env;
  const settled = !streaming && message !== undefined;
  const mayAct = access === "full" && message !== undefined;
  const id = blockId(projectId, message?.key ?? "", index);
  const store = useBlockState(id, settled);
  const [problem, setProblem] = useState<Problem>();
  const [sourceShown, setSourceShown] = useState(false);
  const pressed = useRef("");
  const fills = useRef(new Map<string, string>());

  function act(action: Action, text: string) {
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
      const ref = parseEeveeRef(text, routerSource);
      if (!ref) return setProblem({ text: "This link doesn’t lead anywhere." });
      openEeveeRef(env, ref);
    }
  }
  function refuse(by: Refusal) {
    if (by === "program")
      setProblem({ text: "Part of this block has an error, so its buttons can’t do this." });
    else if (streaming)
      setProblem({
        text: "You can use this once the reply is finished.",
        quiet: true,
        passing: true,
      });
    else if (message?.end)
      setProblem({
        text: "This reply wasn’t finished, so its buttons can’t do this.",
        quiet: true,
      });
    else setProblem({ text: "This block can’t control Eevee." });
  }
  const latest = useRef({ act, refuse, mayAct });
  useLayoutEffect(() => {
    latest.current = { act, refuse, mayAct };
  });
  const runAction = useCallback(
    (action: Action, text: string) => latest.current.act(action, text),
    [],
  );
  const accepts = useCallback(() => latest.current.mayAct, []);
  const refused = useCallback((by: Refusal) => latest.current.refuse(by), []);
  const eventFailed = useCallback(
    (cause: Diagnostic) => setProblem({ text: "That didn’t work, so nothing changed.", cause }),
    [],
  );
  const [crashes, addCrash] = useReducer((count: number) => count + 1, 0);

  const [compile] = useState(() => createCompiler({ preview: true }));
  const program = useMemo(() => compile(code, { partial: !closed }), [code, closed, compile]);
  const evaluation = useEvaluation({
    program,
    store,
    env,
    locale,
    act: runAction,
    accepts,
    refused,
    failed: eventFailed,
  });
  const cutShort = !streaming && !closed;
  const kept = streaming || isKept({ closed }, message?.end);
  const empty = evaluation.shown === "source" || (cutShort && isBlank(evaluation.tree));
  const usable = kept && !empty ? evaluation : undefined;
  const [good, setGood] = useState(usable);
  if (streaming && usable && good !== usable) setGood(usable);
  const shown = usable ?? (streaming ? good : undefined);
  const tree = shown?.tree;

  const content = useMemo<ReactNode>(
    () =>
      tree &&
      toReact(tree, {
        streaming,
        crashed: addCrash,
        run(tag, key, handler) {
          setProblem(undefined);
          pressed.current = key;
          if (tag === "Input" || tag === "Diff") store.typing(handler);
          else handler();
        },
      }),
    [tree, streaming, store],
  );
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (section.current && tree)
      setBlockText(section.current, {
        initial: () => genuiMarkdown(code, { locale, partial: !closed }) ?? "",
        current: () => viewMarkdown(tree),
      });
  }, [code, closed, locale, tree]);
  const changed = settled && kept && store.touched().length > 0;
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

  function details(cause: Diagnostic | undefined) {
    if (!cause || streaming) return;
    const block = index + 1;
    const where =
      cause.line === undefined
        ? t("GenUI block {block}", { block })
        : t("GenUI block {block} · line {line}", { block, line: cause.line });
    return (
      <ErrorDetails
        cause={cause}
        code={closed && (changed || problem?.cause) ? code : undefined}
        where={where}
        quote={message?.quote}
      />
    );
  }

  if (!streaming && !tree) {
    return (
      <>
        {(closed || changed) && (
          <p className="genui-failed">
            {t("This block can’t be shown, so here is its source.")}
            {reset}
          </p>
        )}
        {closed && details(evaluation.diagnostics[0])}
        {source}
      </>
    );
  }

  const gaps = streaming ? 0 : (shown?.diagnostics.filter(losesContent).length ?? 0) + crashes;
  const tickets =
    !streaming && shown
      ? liveTickets({
          reads: shown.reads,
          cards: ticketCards(shown.tree, projectId),
          source: {
            tickets: env.tickets,
            waitingTickets: env.waitingTickets,
            gone: env.isTicketGone,
          },
          since: message?.at ?? Number.POSITIVE_INFINITY,
        })
      : undefined;
  const notes =
    tickets &&
    [
      ...(tickets.live ? [t(tickets.changed ? "Live · changed since this reply" : "Live")] : []),
      ...(tickets.loading.length
        ? [t("Loading {tickets}…", { tickets: tickets.loading.join(", ") })]
        : []),
      ...(tickets.missing.length
        ? [t("No longer exists: {tickets}", { tickets: tickets.missing.join(", ") })]
        : []),
    ].join(" · ");
  const values = changed && message.quote && tree ? controlValues(tree) : [];
  const building = streaming && (!tree || !closed);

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
      aria-busy={building || undefined}
      onKeyDown={onKeyDown}
    >
      {tree && (
        <div className="genui-stack">
          <BlockImages env={env} routerSource={routerSource}>
            <Body>{content}</Body>
          </BlockImages>
        </div>
      )}
      {building && <Working />}
      {problem && (streaming || !problem.passing) && (
        <>
          <p className="genui-problem" data-quiet={problem.quiet} role="alert">
            {t(problem.text)}
          </p>
          {details(problem.cause)}
        </>
      )}
      {(notes || gaps > 0 || cutShort || changed) && (
        <footer className="genui-host">
          {notes && <span>{notes}</span>}
          {(gaps > 0 || cutShort) && (
            <span>
              {gaps > 0 && <span>{t("{count} parts can’t be shown", { count: gaps })}</span>}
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
      {gaps > 0 && details(shown?.diagnostics.find(losesContent))}
      {(gaps > 0 || cutShort) && sourceShown && source}
    </section>
  );
}
