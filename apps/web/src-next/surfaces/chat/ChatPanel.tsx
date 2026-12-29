import { extractContentText, partialTextOf, routerInputData } from "@eevee/protocol";
import { useRef } from "react";
import { Composer } from "../../composer/Composer.tsx";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useProjectRoute } from "../../router-store.ts";
import { useAgent } from "../../store/agent-store.ts";
import { EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import "./chat.css";

export function ChatPanel({ active }: SurfaceProps) {
  const { projectId } = useProjectRoute();
  const agent = useAgent(projectId, { kind: "router" }, { active });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/chat`, scroll, active && !!agent.view, "end");
  const messages = agent.entries
    .flatMap((entry) => {
      const input = routerInputData(entry);
      if (input)
        return [
          {
            key: String(entry.id),
            user: true,
            text: input.text || pickLabel(locale, "附件", "Attachment"),
          },
        ];
      return (entry.model ?? []).flatMap((message, index) => {
        if (message.role !== "assistant" && message.role !== "user") return [];
        const text = extractContentText(message.content);
        return text ? [{ key: `${entry.id}:${index}`, user: message.role === "user", text }] : [];
      });
    })
    .slice(-16);
  const live = partialTextOf(agent.live);
  const states = {
    open: agent.live?.run
      ? pickLabel(locale, "运行中", "Running")
      : pickLabel(locale, "已连接", "Connected"),
    connecting: pickLabel(locale, "连接中", "Connecting"),
    closed: pickLabel(locale, "已断开", "Offline"),
    error: pickLabel(locale, "连接异常", "Disconnected"),
  };
  return (
    <div className="panel-stack">
      <header className="app-heading">
        <strong>Router</strong>
        <span className="panel-meta" data-connection={agent.connection}>
          {states[agent.connection]}
        </span>
      </header>
      {agent.error !== undefined && <ErrorBanner error={agent.error} />}
      <div className="panel-scroll chat-messages" ref={scroll}>
        {!agent.view && !agent.error && <Spinner />}
        {agent.view && !messages.length && !live && (
          <EmptyState title={pickLabel(locale, "开始对话", "Start a conversation")} />
        )}
        {messages.map(({ key, user, text }) => (
          <article data-role={user ? "user" : "router"} key={key}>
            <strong className="panel-meta">
              {user ? pickLabel(locale, "你", "You") : "Router"}
            </strong>
            <p className="panel-prose">{text}</p>
          </article>
        ))}
        {live && (
          <article data-role="router">
            <strong className="panel-meta">Router</strong>
            <p className="panel-prose">{live}</p>
          </article>
        )}
      </div>
      <Composer active={active} projectId={projectId} />
    </div>
  );
}
