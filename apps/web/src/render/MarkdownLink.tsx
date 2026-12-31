import type { ProjectId } from "@eevee/protocol";
import { Fragment, type ReactNode, useContext, useEffect, useRef } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { formatHash } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { errorToast } from "../ui/index.ts";
import { labels } from "./labels.ts";
import { userTextLinks } from "./lexer.ts";
import { ContentSource, type DeferredLink, parseMarkdownLink, resolveLink } from "./links.ts";

export function UserText({
  text,
  entryId,
  projectId,
  render = (part) => part,
}: {
  text: string;
  entryId?: number;
  projectId: ProjectId;
  render?: (part: string) => ReactNode;
}) {
  let offset = 0;
  return (
    <ContentSource value={entryId === undefined ? undefined : { entryId }}>
      {userTextLinks(text).map(({ raw, href }) => {
        offset += raw.length;
        const content = render(raw);
        return href ? (
          <MarkdownLink key={offset} href={href} projectId={projectId}>
            {content}
          </MarkdownLink>
        ) : (
          <Fragment key={offset}>{content}</Fragment>
        );
      })}
    </ContentSource>
  );
}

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
  title,
  children,
}: {
  href: string;
  projectId?: ProjectId;
  title?: string | null;
  children: ReactNode;
}) {
  const target = parseMarkdownLink(
    href,
    projectId,
    globalThis.location?.origin,
    useContext(ContentSource),
  );
  if (!target) return <>{children}</>;
  if (target.kind === "external")
    return (
      <a href={target.href} title={title ?? undefined} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  if (target.kind !== "internal")
    return (
      <ResolvedLink key={JSON.stringify(target)} target={target} title={title ?? href}>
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
