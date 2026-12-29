import { extractContentText, partialTextOf } from "@eevee/protocol";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useAgent } from "../../store/agent-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { Button, EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import "./session.css";

export function WorkerSessionSurface({ active }: SurfaceProps) {
  const { projectId, ticketId, workerId } = useProjectRoute();
  if (!ticketId || !workerId) throw new Error("Expected a worker");
  const { ticket } = useTicket(projectId, ticketId, { active });
  const agent = useAgent(projectId, { kind: "worker", ticketId, workerId }, { active });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/${ticketId}/${workerId}`, scroll, active && !!agent.view, "end");
  const messages = agent.entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message, index) => {
      if (message.role !== "user" && message.role !== "assistant") return [];
      const text = extractContentText(message.content);
      return text ? [{ key: `${entry.id}:${index}`, text, router: message.role === "user" }] : [];
    }),
  );
  const live = partialTextOf(agent.live);
  return (
    <div className="panel-stack">
      <div className="panel-inset panel-toolbar">
        <h1 className="panel-title">
          {ticket?.workers.find((w) => w.id === workerId)?.title ?? workerId}
        </h1>
        <Button
          size="sm"
          variant="outline"
          onClick={() => navigate({ view: "tasks", projectId, ticketId, workerId })}
        >
          {pickLabel(locale, "任务", "Tasks")}
        </Button>
      </div>
      {agent.error !== undefined && <ErrorBanner error={agent.error} />}
      <div ref={scroll} className="panel-scroll worker-messages">
        {!agent.view && !agent.error && <Spinner />}
        {agent.view && !messages.length && !live && (
          <EmptyState title={pickLabel(locale, "暂无消息", "No messages")} />
        )}
        {messages.map((message) => (
          <article key={message.key} data-role={message.router ? "router" : "worker"}>
            <strong className="panel-meta">{message.router ? "Router" : "Worker"}</strong>
            <p className="panel-prose">{message.text}</p>
          </article>
        ))}
        {live && (
          <article data-role="worker">
            <strong className="panel-meta">Worker</strong>
            <p className="panel-prose">{live}</p>
          </article>
        )}
      </div>
    </div>
  );
}
