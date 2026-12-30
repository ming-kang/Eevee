import { type ProjectId, parseEeveeRef } from "@eevee/protocol";
import type { Token, Tokens } from "marked";
import {
  type ComponentType,
  createElement,
  Fragment,
  lazy,
  memo,
  type ReactNode,
  Suspense,
} from "react";
import { CodeBlock } from "./CodeBlock.tsx";
import { closedDiagram } from "./diagram-policy.ts";
import { Formula } from "./Formula.tsx";
import { lexMarkdown, type ViewToken } from "./lexer.ts";
import type { MarkdownFile } from "./links.ts";
import { MarkdownImage } from "./MarkdownImage.tsx";
import { MarkdownLink } from "./MarkdownLink.tsx";
import { MermaidBlock } from "./MermaidBlock.tsx";
import { TicketCard } from "./TicketCard.tsx";
import "./render.css";

export type MarkdownViewProps = {
  text: string;
  projectId?: ProjectId;
  file?: MarkdownFile;
  className?: string;
};

type BlockProps = { token: Tokens.Code; projectId?: ProjectId };
const GenuiBlock = lazy<ComponentType<BlockProps>>(() =>
  import("./genui/GenuiBlock.tsx").catch(() => ({
    default: ({ token }: BlockProps) => <CodeBlock language="genui" text={token.text} />,
  })),
);

function renderTokens(
  tokens: Token[],
  projectId?: ProjectId,
  file?: MarkdownFile,
  linked = false,
  offsets?: Map<ViewToken, number>,
): ReactNode {
  let offset = 0;
  return tokens.map((token) => {
    const key = offset;
    offset += token.raw.length;
    const block = token as ViewToken;
    return (
      <Fragment key={key}>
        {renderToken(block, projectId, file, linked, offsets?.get(block))}
      </Fragment>
    );
  });
}

function renderToken(
  token: ViewToken,
  projectId: ProjectId | undefined,
  file: MarkdownFile | undefined,
  linked: boolean,
  sourceOffset?: number,
): ReactNode {
  const children = (tokens: Token[]) => renderTokens(tokens, projectId, file, linked);
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "text":
      return token.tokens ? children(token.tokens) : token.text;
    case "html":
    case "escape":
      return token.text;
    case "br":
      return <br />;
    case "hr":
      return <hr />;
    case "heading":
      return createElement(
        `h${token.depth}`,
        { "data-source-offset": sourceOffset },
        children(token.tokens),
      );
    case "strong":
    case "em":
    case "del":
    case "blockquote":
      return createElement(token.type, null, children(token.tokens));
    case "paragraph": {
      const only = token.tokens.length === 1 && token.tokens[0];
      if (
        projectId &&
        only &&
        only.type === "link" &&
        typeof only.href === "string" &&
        only.tokens?.every((child) => child.type === "text")
      ) {
        const ref = parseEeveeRef(only.href);
        if (ref?.kind === "ticket" && (!ref.projectId || ref.projectId === projectId)) {
          const title =
            only.text !== only.href &&
            only.text !== ref.ticketId &&
            only.text !== `@${ref.ticketId}`
              ? only.text
              : undefined;
          return (
            <TicketCard projectId={projectId} ticketId={ref.ticketId}>
              {title}
            </TicketCard>
          );
        }
      }
      return <p data-source-offset={sourceOffset}>{children(token.tokens)}</p>;
    }
    case "formula":
      return <Formula text={token.text} display={token.display} />;
    case "codespan":
      return <code>{token.text}</code>;
    case "code": {
      const language = token.lang?.split(/\s+/)[0] ?? "";
      const source = <CodeBlock text={token.text} language={language} />;
      if (language.toLowerCase() === "mermaid" && closedDiagram(token.raw))
        return <MermaidBlock text={token.text} />;
      if (language.toLowerCase() !== "genui") return source;
      return (
        <Suspense fallback={source}>
          <GenuiBlock token={token} projectId={projectId} />
        </Suspense>
      );
    }
    case "list":
      return token.ordered ? (
        <ol start={token.start || 1}>{children(token.items)}</ol>
      ) : (
        <ul>{children(token.items)}</ul>
      );
    case "list_item":
      return <li className={token.task ? "md-task" : undefined}>{children(token.tokens)}</li>;
    case "checkbox":
      return <input type="checkbox" disabled checked={token.checked} />;
    case "link":
      return (
        <MarkdownLink projectId={projectId} file={file} href={token.href} title={token.title}>
          {renderTokens(token.tokens, projectId, file, true)}
        </MarkdownLink>
      );
    case "image":
      return (
        <MarkdownImage
          src={token.href}
          from={file}
          alt={token.text || token.title || ""}
          projectId={projectId}
          linked={linked}
        />
      );
    case "table": {
      const cell = (item: Tokens.TableCell, column: number) => {
        const Tag = item.header ? "th" : "td";
        return (
          <Tag
            key={column}
            data-compact={item.text.length <= 14}
            style={{ textAlign: item.align ?? undefined }}
          >
            {children(item.tokens)}
          </Tag>
        );
      };
      const row = (cells: Tokens.TableCell[], index: number) => (
        <tr key={index}>{cells.map(cell)}</tr>
      );
      return (
        <div className="md-table">
          <table>
            <thead>{row(token.header, 0)}</thead>
            <tbody>{token.rows.map(row)}</tbody>
          </table>
        </div>
      );
    }
  }
}

export const MarkdownView = memo(function MarkdownView({
  text,
  projectId,
  file,
  className = "",
}: MarkdownViewProps) {
  const offsets = file ? new Map<ViewToken, number>() : undefined;
  const tokens = lexMarkdown(text, offsets);
  return (
    <div data-markdown-view="" className={`md-view ${className}`}>
      {renderTokens(tokens, projectId, file, false, offsets)}
    </div>
  );
});
