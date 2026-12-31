import { isClosedTicket, type ProjectId, projectFileRoots, ticketSearchId } from "@eevee/protocol";
import { AlignLeft, FileText, Sparkles, SquareTerminal, Ticket } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { createHighlighter, type HighlightFn, trailEntries } from "../shell-overlays/file-rows.ts";
import { useProject, useProjects } from "../store/projects-store.ts";
import {
  type Completion,
  commandChoices,
  completionTabEnter,
  fileChoices,
  insertCompletion,
  triggerAt,
} from "./completion-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { applyTextEdit, enterAction } from "./input-model.ts";
import { useLabels } from "./labels.ts";
import "./completions.css";

const groups = {
  "zh-CN": {
    command: "指令",
    template: "提示模板",
    skill: "技能",
    ticket: "工单",
    file: "文件",
    work: "项目文件",
  },
  en: {
    command: "Commands",
    template: "Prompt templates",
    skill: "Skills",
    ticket: "Tickets",
    file: "Files",
    work: "Project files",
  },
};
const icons = {
  command: SquareTerminal,
  template: AlignLeft,
  skill: Sparkles,
  ticket: Ticket,
  file: FileText,
};

async function loadCommands(projectId: ProjectId, signal: AbortSignal) {
  const [templates, skills] = await Promise.allSettled([
    client.listPromptTemplates(projectId, signal),
    client.skills(projectId).list(signal),
  ]);
  const commands: Completion[] = [];
  if (templates.status === "fulfilled")
    for (const { name, description, argumentHint } of templates.value.templates) {
      commands.push({
        kind: "template",
        insert: `/${name}`,
        label: description || name,
        hint: [`/${name}`, argumentHint].filter(Boolean).join(" "),
      });
    }
  if (skills.status === "fulfilled")
    for (const { name, description, effectiveMode } of skills.value.skills) {
      if (effectiveMode !== "disabled")
        commands.push({
          kind: "skill",
          insert: `/skill:${name}`,
          label: description || name,
          hint: `/skill:${name}`,
        });
    }
  return { commands, failed: templates.status === "rejected" || skills.status === "rejected" };
}

function marked(text: string, highlight: HighlightFn) {
  let offset = 0;
  return highlight(text).map((part) => {
    offset += part.text.length;
    return part.hit ? <mark key={offset}>{part.text}</mark> : part.text;
  });
}

function directory(item: Completion, options: Completion[], highlight: HighlightFn) {
  const segments = item.hint.split("/");
  const peers = options
    .filter((other) => other.kind === "file" && other.label === item.label && other !== item)
    .map((other) => other.hint.split("/"));
  const keyDirs = segments.map((segment, i) => peers.some((peer) => peer[i] !== segment));
  return (
    <span className="cmp-trail">
      {trailEntries(segments, keyDirs).map((entry) => (
        <Fragment key={entry.key}>
          {entry.separator && <span className="cmp-separator">/</span>}
          <span className={entry.keyDir ? "cmp-distinct" : undefined}>
            {marked(entry.segment, highlight)}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

export function useCompletions(projectId: ProjectId, store: DraftStore, active: boolean) {
  const t = useLabels();
  const labels = groups[useLocale()];
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<{ projectId: ProjectId; text: string; cursor: number }>();
  const [selection, setSelection] = useState<string>();
  const text = store.snapshot().draft.text;
  const trigger =
    active && target?.projectId === projectId && target.text === text
      ? triggerAt(text, target.cursor)
      : undefined;
  const mention = trigger?.kind === "mention";
  const slash = trigger?.kind === "slash";
  const inline = !!trigger?.start;
  const q = trigger?.query ?? "";
  const { tickets } = useProject(projectId, { active: mention });
  const project = useProjects().projects.find((project) => project.id === projectId);
  const commands = useQuery(`${projectId}:commands`, slash, (signal) =>
    loadCommands(projectId, signal),
  );
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    if (!mention || !q) {
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(() => setDebounced(q), 120);
    return () => window.clearTimeout(timer);
  }, [mention, q]);
  const files = useQuery(`${projectId}:files:${q}`, mention && q === debounced, (signal) =>
    client.listProjectFiles(projectId, { q, limit: q ? 8 : 2, signal }),
  );
  const ticketQuery = q.replace(/^#(?=\d)/, "");
  const found = useQuery(
    `${projectId}:tickets:${ticketQuery}`,
    mention && !!q && q === debounced,
    (signal) => client.searchTickets(projectId, { q: ticketQuery, limit: 8 }, signal),
  );
  const loading = slash ? commands.loading : files.loading || found.loading || q !== debounced;
  const failed = slash ? commands.data?.failed || commands.error : files.error || found.error;
  const options = useMemo(() => {
    if (slash) {
      const compact: Completion = {
        kind: "command",
        label: t.compact,
        insert: "/compact",
        hint: "/compact",
      };
      if (loading && q) return [];
      return commandChoices([compact, ...(commands.data?.commands ?? [])], q, inline);
    }
    if (!mention || loading) return [];
    const matches =
      found.data?.tickets ??
      tickets.filter((ticket) =>
        !q
          ? !isClosedTicket(ticket)
          : `${ticket.id} ${ticket.title}`.toLowerCase().includes(ticketQuery.toLowerCase()),
      );
    const ticketOptions = matches.slice(0, 8).map(
      ({ id, title }): Completion => ({
        kind: "ticket",
        label: `#${id.slice(2)} ${title}`,
        insert: `@${id}`,
        hint: "",
      }),
    );
    const suggestions = fileChoices(
      files.data?.files ?? [],
      project ? projectFileRoots(project) : [],
      labels.work,
    );
    return ticketSearchId(ticketQuery) && !suggestions.some((file) => file.label === q)
      ? [...ticketOptions, ...suggestions]
      : [...suggestions, ...ticketOptions];
  }, [
    mention,
    slash,
    inline,
    q,
    ticketQuery,
    found.data,
    tickets,
    files.data,
    project,
    commands.data,
    t.compact,
    loading,
    labels.work,
  ]);
  const selected = selection
    ? options.findIndex((option) => option.insert === selection)
    : options.length
      ? 0
      : -1;
  useLayoutEffect(() => {
    const menu = list.current;
    const choice = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !choice) return;
    if (!selected) menu.scrollTop = 0;
    else if (choice.offsetTop < menu.scrollTop) menu.scrollTop = choice.offsetTop;
    else if (choice.offsetTop + choice.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = choice.offsetTop + choice.offsetHeight - menu.clientHeight;
  }, [selected]);
  function close() {
    setTarget(undefined);
    setSelection(undefined);
  }
  function update(text: string, cursor: number) {
    if (target?.projectId === projectId && target.text === text && target.cursor === cursor) return;
    setTarget({ projectId, text, cursor });
    setSelection(undefined);
  }
  function pick(item: Completion) {
    if (!trigger || store.snapshot().draft.text !== text) return;
    applyTextEdit(store, insertCompletion(text, trigger, item));
    close();
  }
  function handle(event: KeyboardEvent<HTMLTextAreaElement>, modifier = false) {
    if (!trigger) return false;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (event.key === "Escape") close();
    else if (plain && (event.key === "ArrowUp" || event.key === "ArrowDown") && options.length) {
      const next =
        event.key === "ArrowUp"
          ? (selected <= 0 ? options.length : selected) - 1
          : (selected + 1) % options.length;
      setSelection(options[next]?.insert);
    } else if (plain && (event.key === "Tab" || event.key === "Enter")) {
      const choice = options[selected];
      const action = completionTabEnter({
        tab: event.key === "Tab",
        repeat: event.repeat,
        newline: event.key === "Enter" && enterAction(event, modifier) === "newline",
        hasChoice: !!choice,
      });
      if (action === "pass") return false;
      if (action === "pick" && choice) pick(choice);
      if (action === "close") close();
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  const highlight = createHighlighter(q.length <= 512 ? q.split("/") : []);
  return {
    update,
    close,
    handle,
    attrs: {
      "aria-autocomplete": "list" as const,
      "aria-controls": trigger ? id : undefined,
      "aria-activedescendant": selected >= 0 ? `${id}-${selected}` : undefined,
    },
    menu: trigger && (
      <div
        className="cmp-options"
        ref={list}
        role="listbox"
        id={id}
        aria-label={slash ? t.commands : t.mentions}
        onMouseDown={(e) => e.preventDefault()}
      >
        {options.map((item, i) => {
          const Icon = icons[item.kind];
          const file = item.kind === "file";
          return (
            <Fragment key={item.insert}>
              {options[i - 1]?.kind !== item.kind && (
                <div className="cmp-group" aria-hidden="true">
                  {labels[item.kind]}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={i === selected}
                aria-label={[labels[item.kind], item.label, item.hint].filter(Boolean).join(" · ")}
                tabIndex={-1}
                id={`${id}-${i}`}
                onClick={() => pick(item)}
                onMouseMove={() => setSelection(item.insert)}
                title={[item.label, item.hint].filter(Boolean).join(" · ")}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="cmp-option-label">
                  <span>{marked(item.label, highlight)}</span>
                  {file && directory(item, options, highlight)}
                </span>
                {!file && item.hint && (
                  <span className="cmp-invoke">{marked(item.hint, highlight)}</span>
                )}
              </button>
            </Fragment>
          );
        })}
        {(!!failed || !options.length) && (
          <div className="cmp-group">{failed ? t.partial : loading ? t.loading : t.none}</div>
        )}
      </div>
    ),
  };
}
