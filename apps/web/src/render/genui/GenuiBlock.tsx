import {
  createCompiler,
  createStateStore,
  type GenuiFence,
  genuiFence,
  type Program,
} from "@eevee/genui";
import type { ProjectId, TicketId, TicketSummary } from "@eevee/protocol";
import type { Tokens } from "marked";
import {
  Component,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale } from "../../i18n.ts";
import { projectStore } from "../../store/projects-store.ts";
import { useShared } from "../../store/shared.ts";
import { Button } from "../../ui/index.ts";
import { CodeBlock } from "../CodeBlock.tsx";
import { labels } from "../labels.ts";
import { useHistoricalTicket } from "../TicketCard.tsx";
import { useVisible } from "../use-visible.ts";
import { renderLocal } from "./local.ts";
import { preference } from "./preference.ts";
import { renderView } from "./View.tsx";
import "./genui.css";
import "./visuals.css";

const empty = () => undefined;
const idle = () => empty;

function useSnapshot(program: Program, visible: boolean, projectId?: ProjectId) {
  const needsProject = program.source.includes("useTicket");
  const store = needsProject && projectId ? projectStore(projectId) : undefined;
  return useSyncExternalStore(store?.subscription(visible) ?? idle, store?.getSnapshot ?? empty);
}

class BlockBoundary extends Component<{ children: ReactNode; code: string }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (
      <CodeBlock language="genui" text={this.props.code} />
    ) : (
      this.props.children
    );
  }
}

function ReadEarlier({
  projectId,
  id,
  active,
  receive,
}: {
  projectId: ProjectId;
  id: TicketId;
  active: boolean;
  receive: (id: TicketId, ticket: TicketSummary | null) => void;
}) {
  const ticket = useHistoricalTicket(projectId, id, active);
  useEffect(() => {
    if (ticket !== undefined) receive(id, ticket);
  }, [id, ticket, receive]);
  return null;
}

function Preview({
  fence,
  projectId,
  visible,
}: {
  fence: GenuiFence;
  projectId?: ProjectId;
  visible: boolean;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const [compile] = useState(() => createCompiler({ preview: true }));
  const { code, closed } = fence;
  const program = useMemo(() => compile(code, { partial: !closed }), [code, closed, compile]);
  const snapshot = useSnapshot(program, visible, projectId);
  const [state, setState] = useState(() => createStateStore());
  const [problem, setProblem] = useState<string>();
  const [version, changed] = useReducer((id: number) => id + 1, 0);
  useEffect(() => state.subscribe(changed), [state]);
  const [history, setHistory] = useState(() => new Map<TicketId, TicketSummary | null>());
  const receive = useCallback(
    (id: TicketId, ticket: TicketSummary | null) =>
      setHistory((previous) =>
        previous.get(id) === ticket ? previous : new Map(previous).set(id, ticket),
      ),
    [],
  );
  const { result, requested } = useMemo(() => {
    void version;
    const requested = new Set<TicketId>();
    const result = renderLocal(
      program,
      state,
      snapshot,
      locale,
      () => setProblem(t.localOnly),
      setProblem,
      (id) => {
        requested.add(id);
        return history.get(id);
      },
    );
    return { result, requested };
  }, [program, state, version, snapshot, locale, t, history]);
  const reads =
    projectId &&
    [...requested].map((id) => (
      <ReadEarlier key={id} id={id} projectId={projectId} active={visible} receive={receive} />
    ));
  if (result.shown === "source")
    return (
      <>
        {reads}
        <CodeBlock language="genui" text={code} />
      </>
    );
  const reset = () => {
    setState(createStateStore());
    setProblem(undefined);
  };
  return (
    <>
      {reads}
      <div className="md-g-stack">{renderView(result.tree, { projectId })}</div>
      {problem && (
        <span className="md-g-notice" role="alert">
          {problem}
        </span>
      )}
      {state.touched().length > 0 && (
        <Button size="sm" onClick={reset}>
          <span>{t.reset}</span>
        </Button>
      )}
      {closed && result.shown === "partly" && (
        <details className="md-g-notice">
          <summary>
            {t.incomplete} · {t.source}
          </summary>
          {result.diagnostics[0]?.message}
          <CodeBlock language="genui" text={code} />
        </details>
      )}
    </>
  );
}

export default memo(
  function GenuiBlock({ token, projectId }: { token: Tokens.Code; projectId?: ProjectId }) {
    const { ref, visible } = useVisible<HTMLElement>();
    const { enabled } = useShared(preference, visible);
    const t = labels[useLocale()];
    const fence = genuiFence(token);
    return (
      <section
        ref={ref}
        className="md-genui"
        aria-label={t.interactive}
        aria-busy={enabled && !fence?.closed}
      >
        {fence && enabled ? (
          <BlockBoundary key={fence.closed ? fence.code : ""} code={fence.code}>
            <Preview key={projectId} projectId={projectId} visible={visible} fence={fence} />
          </BlockBoundary>
        ) : (
          <CodeBlock language="genui" text={token.text} />
        )}
      </section>
    );
  },
  (a, b) => a.token.raw === b.token.raw && a.projectId === b.projectId,
);
