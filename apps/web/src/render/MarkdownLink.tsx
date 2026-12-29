import type { ProjectId } from "@eevee/protocol";
import { type ReactNode, useEffect, useRef } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { formatHash } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { errorToast } from "../ui/index.ts";
import { labels } from "./labels.ts";
import { type DeferredLink, type MarkdownFile, parseMarkdownLink, resolveLink } from "./links.ts";

let pending: AbortController | undefined;

function ResolvedLink({
  target,
  title,
  children,
}: {
  target: DeferredLink;
  title?: string;
  children: ReactNode;
}) {
  const t = labels[useLocale()];
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  async function open() {
    pending?.abort();
    const origin = getRoute();
    const controller = new AbortController();
    pending = controller;
    request.current = controller;
    const current = () => !controller.signal.aborted && getRoute() === origin;
    try {
      const route = await resolveLink(client, target, controller.signal);
      if (current()) navigate(route);
    } catch (error) {
      if (current()) errorToast(t.linkError, error);
    } finally {
      if (pending === controller) pending = undefined;
    }
  }
  return (
    <button type="button" className="md-ref" title={title} onClick={open}>
      {children}
    </button>
  );
}

export function MarkdownLink({
  href,
  projectId,
  file,
  title,
  children,
}: {
  href: string;
  projectId?: ProjectId;
  file?: MarkdownFile;
  title?: string | null;
  children: ReactNode;
}) {
  const target = parseMarkdownLink(href, projectId, globalThis.location?.origin, file);
  if (!target) return <>{children}</>;
  if (target.kind === "external")
    return (
      <a href={target.href} title={title ?? undefined} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  if (target.kind !== "internal")
    return (
      <ResolvedLink key={href} target={target} title={title ?? href}>
        {children}
      </ResolvedLink>
    );
  return (
    <a
      href={formatHash(target.route)}
      title={title ?? undefined}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        pending?.abort();
        navigate(target.route);
      }}
    >
      {children}
    </a>
  );
}
