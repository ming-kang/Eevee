import { isClosedTicket, type ProjectId, projectFileRoots } from "@eevee/protocol";
import { FileText, Hash, Slash } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { useProject, useProjects } from "../store/projects-store.ts";
import {
  type Completion,
  completionTabEnter,
  fileChoices,
  insertCompletion,
  triggerAt,
} from "./completion-model.ts";
import { readyFile } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { enterAction } from "./input-model.ts";
import { useLabels } from "./labels.ts";

async function loadCommands(projectId: ProjectId, signal: AbortSignal) {
  const [templates, skills] = await Promise.allSettled([
    client.listPromptTemplates(projectId, signal),
    client.skills(projectId).list(signal),
  ]);
  const commands: Completion[] = [];
  if (templates.status === "fulfilled")
    for (const { name, description, argumentHint } of templates.value.templates) {
      commands.push({
        kind: "command",
        insert: `/${name}`,
        label: `/${name}`,
        hint: [argumentHint, description].filter(Boolean).join(" · "),
      });
    }
  if (skills.status === "fulfilled")
    for (const { name, description, effectiveMode } of skills.value.skills) {
      if (effectiveMode !== "disabled")
        commands.push({
          kind: "command",
          insert: `/skill:${name}`,
          label: `/skill:${name}`,
          hint: description,
        });
    }
  return { commands, failed: templates.status === "rejected" || skills.status === "rejected" };
}

export function useCompletions(
  projectId: ProjectId,
  store: DraftStore,
  area: RefObject<HTMLTextAreaElement | null>,
  active: boolean,
) {
  const t = useLabels();
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<{ text: string; cursor: number }>();
  const [index, setIndex] = useState(0);
  const text = store.snapshot().draft.text;
  const trigger = active && target?.text === text ? triggerAt(text, target.cursor) : undefined;
  const mention = trigger?.kind === "mention";
  const slash = trigger?.kind === "slash";
  const q = trigger?.query ?? "";
  const { tickets } = useProject(projectId, { active: mention });
  const project = useProjects().projects.find((project) => project.id === projectId);
  const roots = useMemo(() => (project ? projectFileRoots(project) : undefined), [project]);
  const templates = useQuery(`${projectId}:commands`, slash, (signal) =>
    loadCommands(projectId, signal),
  );
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    if (!mention || !q) {
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(() => setDebounced(q), 150);
    return () => window.clearTimeout(timer);
  }, [mention, q]);
  const files = useQuery(`${projectId}:files:${q}`, mention && q === debounced, (signal) =>
    client.listProjectFiles(projectId, { q, limit: 8, signal }),
  );
  const found = useQuery(`${projectId}:tickets:${q}`, mention && !!q && q === debounced, (signal) =>
    client.searchTickets(projectId, { q, limit: 8 }, signal),
  );
  const options = useMemo(() => {
    const needle = q.toLowerCase();
    if (slash) {
      const compact: Completion = {
        kind: "command",
        label: "/compact",
        hint: t.compact,
        insert: "/compact",
      };
      const rank = (c: Completion) =>
        c.label.toLowerCase().startsWith(`/${needle}`)
          ? 0
          : c.label.toLowerCase().includes(needle)
            ? 1
            : 2;
      return [compact, ...(templates.data?.commands ?? [])]
        .filter((c) => rank(c) !== 2 || c.hint.toLowerCase().includes(needle))
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, 20);
    }
    if (!mention) return [];
    const matches =
      found.data?.tickets ??
      tickets.filter((ticket) =>
        !q
          ? !isClosedTicket(ticket)
          : `${ticket.id} ${ticket.title}`.toLowerCase().includes(needle),
      );
    const ticketOptions = matches.slice(0, 8).map(
      ({ id, title }): Completion => ({
        kind: "ticket",
        label: `${id} · ${title}`,
        insert: `@${id}`,
        hint: "",
      }),
    );
    const suggestions = fileChoices(files.data?.files ?? [], roots);
    if (suggestions[0]?.label.toLowerCase() === needle) return [...suggestions, ...ticketOptions];
    return [...ticketOptions.slice(0, 5), ...suggestions, ...ticketOptions.slice(5)];
  }, [mention, slash, q, found.data, tickets, files.data, roots, templates.data, t.compact]);
  const loading = slash
    ? templates.loading
    : files.loading || found.loading || (!!q && q !== debounced);
  const failed = slash ? templates.data?.failed || templates.error : files.error || found.error;
  const selected = Math.min(index, options.length - 1);
  useLayoutEffect(() => {
    if (selected >= 0) list.current?.children[selected]?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  function close() {
    setTarget(undefined);
  }
  function update(text: string, cursor: number) {
    setTarget({ text, cursor });
    setIndex(0);
  }
  function pick(item: Completion) {
    if (!trigger || store.snapshot().draft.text !== text) return;
    const result = insertCompletion(text, trigger, item);
    store.change((current) => ({
      ...current,
      text: result.text,
      attachments: item.attachment
        ? [...current.attachments, readyFile(item.attachment)]
        : current.attachments,
    }));
    close();
    requestAnimationFrame(() => {
      const node = area.current;
      if (node?.value !== result.text || node.disabled) return;
      node.focus();
      node.setSelectionRange(result.cursor, result.cursor);
    });
  }
  function handle(event: KeyboardEvent<HTMLTextAreaElement>, modifier = false) {
    if (!trigger) return false;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (event.key === "Escape") close();
    else if (plain && (event.key === "ArrowUp" || event.key === "ArrowDown") && options.length)
      setIndex((selected + (event.key === "ArrowUp" ? -1 : 1) + options.length) % options.length);
    else if (plain && (event.key === "Tab" || event.key === "Enter")) {
      const choice = options[selected];
      const action = completionTabEnter(
        {
          tab: event.key === "Tab",
          repeat: event.repeat,
          newline: event.key === "Enter" && enterAction(event, modifier) === "newline",
        },
        { hasChoice: !!choice, loading },
      );
      if (action === "pass") return false;
      if (action === "pick" && choice) pick(choice);
      if (action === "close") close();
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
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
      >
        {options.map((item, i) => {
          const Icon = item.kind === "command" ? Slash : item.kind === "ticket" ? Hash : FileText;
          return (
            <button
              type="button"
              role="option"
              aria-selected={i === selected}
              tabIndex={-1}
              key={`${item.insert}:${item.hint}`}
              id={`${id}-${i}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(item)}
              onMouseMove={() => setIndex(i)}
              title={item.hint || item.label}
            >
              <Icon size={14} />
              <span>{item.label}</span>
              {item.hint && <span>{item.hint}</span>}
            </button>
          );
        })}
        {(!!failed || !options.length) && (
          <span>{failed ? t.partial : loading ? t.loading : t.none}</span>
        )}
      </div>
    ),
  };
}
