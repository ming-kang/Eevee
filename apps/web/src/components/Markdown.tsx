import { Blockquote, Heading, List, Prose, Separator, Text } from "@earendil-works/elanor-react";
import type { TicketId } from "@eevee/protocol";
import { marked, type Token } from "marked";
import { type ReactNode, useMemo } from "react";
import { useI18n } from "../lib/i18n.ts";
import { slugifyHeading } from "../lib/markdown-utils.ts";
import { CodeBlock } from "./markdown/CodeBlock.tsx";
import { EditorialTable } from "./markdown/EditorialTable.tsx";
import { isMarkedToken, renderInline, renderTicketMentionsInText } from "./markdown/inline.tsx";

type RenderBlocksContext = {
  readonly streaming: boolean;
  readonly headingPrefix?: string;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  headingCounter: number;
};

function renderBlocks(
  tokens: readonly Token[],
  prefix: string,
  ctx: RenderBlocksContext,
): ReactNode {
  return tokens.map((token, index) => {
    const key = `${prefix}.${index}`;
    if (!isMarkedToken(token)) return <Text key={key}>{token.raw}</Text>;
    switch (token.type) {
      case "space":
        return null;
      case "heading": {
        const level = Math.min(6, Math.max(3, token.depth + 2)) as 3 | 4 | 5 | 6;
        const headingIdx = ctx.headingCounter++;
        const id =
          ctx.headingPrefix && token.depth <= 3
            ? `${ctx.headingPrefix}-${slugifyHeading(token.text, headingIdx)}`
            : undefined;
        return (
          <Heading key={key} id={id} level={level} variant="app" size={level <= 4 ? 5 : 6}>
            {renderInline(token.tokens, key, ctx.onInspectTicket)}
          </Heading>
        );
      }
      case "paragraph":
        return <Text key={key}>{renderInline(token.tokens, key, ctx.onInspectTicket)}</Text>;
      case "text":
        return (
          <Text key={key}>
            {token.tokens
              ? renderInline(token.tokens, key, ctx.onInspectTicket)
              : renderTicketMentionsInText(token.text, key, ctx.onInspectTicket)}
          </Text>
        );
      case "code":
        return (
          <CodeBlock key={key} code={token.text} lang={token.lang} streaming={ctx.streaming} />
        );
      case "blockquote":
        return <Blockquote key={key}>{renderBlocks(token.tokens, key, ctx)}</Blockquote>;
      case "hr":
        return <Separator key={key} />;
      case "list": {
        const items = token.items.map((item, itemIdx) => {
          const itemKey = `${key}.li.${itemIdx}`;
          const prefixMark = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
          return (
            <List.Item key={itemKey}>
              {prefixMark}
              {renderBlocks(item.tokens, itemKey, ctx)}
            </List.Item>
          );
        });
        return token.ordered ? (
          <List.Root key={key} render={<ol start={token.start || 1} />}>
            {items}
          </List.Root>
        ) : (
          <List.Root key={key}>{items}</List.Root>
        );
      }
      case "table":
        return (
          <EditorialTable
            key={key}
            token={token}
            tableKey={key}
            onInspectTicket={ctx.onInspectTicket}
          />
        );
      case "html":
        return (
          <pre key={key} className="ev-pre">
            {token.text}
          </pre>
        );
      default:
        return <Text key={key}>{token.raw}</Text>;
    }
  });
}

export function Markdown({
  text,
  streaming = false,
  compact = false,
  headingPrefix,
  onInspectTicket,
}: {
  readonly text: string;
  readonly streaming?: boolean;
  readonly compact?: boolean;
  readonly headingPrefix?: string;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const tokens = useMemo(() => marked.lexer(text, { gfm: true, breaks: false }), [text]);
  const ctx: RenderBlocksContext = {
    streaming,
    headingPrefix,
    onInspectTicket,
    headingCounter: 0,
  };
  return (
    <Prose className={compact ? "eevee-markdown ev-md-compact" : "eevee-markdown"}>
      {renderBlocks(tokens, "md", ctx)}
      {streaming && (
        <span
          className="eevee-streaming-dot"
          role="status"
          aria-label={t("transcript.generating")}
        />
      )}
    </Prose>
  );
}
